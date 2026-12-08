import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Stream } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Story } from "effect/ui/testing";
import {
	CheckForUpdate,
	InstallUpdate,
	UpdateBannerNoDeps,
} from "./update-banner";
import { UpdateBannerMessage, UpdateBannerModel } from "./update-banner-model";
import { AppUpdater, UpdateCheckOutcome, UpdaterIpcError } from "./updater-ipc";

describe("UpdateBanner Story", () => {
	it.effect(
		"checks silently at startup and stays quiet when up to date or offline",
		() =>
			Effect.gen(function* () {
				const s = yield* Story.make(UpdateBannerNoDeps, {});
				expect(s.model).toEqual(
					UpdateBannerModel.Checking({ trigger: "startup" }),
				);
				expect(s.subscriptions).toEqual(["menu-check"]);

				s.expectExact(CheckForUpdate).resolve(
					CheckForUpdate,
					UpdateBannerMessage.SucceededCheckForUpdate({
						outcome: UpdateCheckOutcome.UpToDate({ currentVersion: "0.1.0" }),
					}),
				);
				expect(s.model).toEqual(UpdateBannerModel.Idle());

				s.given(UpdateBannerModel.Checking({ trigger: "startup" })).send(
					UpdateBannerMessage.FailedCheckForUpdate({
						kind: "network",
						reason: "Offline",
					}),
				);
				expect(s.model).toEqual(UpdateBannerModel.Idle());
			}),
	);

	it.effect(
		"upgrades an in-flight startup check to manual when the menu item is clicked",
		() =>
			Effect.gen(function* () {
				const s = yield* Story.make(UpdateBannerNoDeps, {});
				s.expectExact(CheckForUpdate)
					.keepPending(CheckForUpdate)
					.send(UpdateBannerMessage.ReceivedMenuCheckRequest());

				expect(s.model).toEqual(
					UpdateBannerModel.Checking({ trigger: "manual" }),
				);
				expect(s.pending.length).toBe(1);

				s.resolve(
					CheckForUpdate,
					UpdateBannerMessage.SucceededCheckForUpdate({
						outcome: UpdateCheckOutcome.UpToDate({ currentVersion: "0.1.0" }),
					}),
				);
				expect(s.model).toEqual(
					UpdateBannerModel.UpToDate({ currentVersion: "0.1.0" }),
				);
			}),
	);

	it.effect(
		"does not stay stuck in Checking or Installing on busy errors and re-checks on staleUpdate",
		() =>
			Effect.gen(function* () {
				const s = yield* Story.make(UpdateBannerNoDeps, {});
				s.resolve(
					CheckForUpdate,
					UpdateBannerMessage.FailedCheckForUpdate({
						kind: "busy",
						reason: "An update check is already running.",
					}),
				);
				expect(s.model).toEqual(UpdateBannerModel.Idle());

				s.send(UpdateBannerMessage.ReceivedMenuCheckRequest())
					.expectExact(CheckForUpdate)
					.resolve(
						CheckForUpdate,
						UpdateBannerMessage.FailedCheckForUpdate({
							kind: "busy",
							reason: "An update installation is already running.",
						}),
					);
				expect(s.model).toEqual(
					UpdateBannerModel.CheckFailed({
						reason: "An update installation is already running.",
					}),
				);

				s.given(
					UpdateBannerModel.Available({
						version: "0.2.0",
						currentVersion: "0.1.0",
						notes: null,
					}),
				)
					.send(UpdateBannerMessage.ClickedInstall())
					.expectExact(InstallUpdate)
					.resolve(
						InstallUpdate,
						UpdateBannerMessage.FailedInstallUpdate({
							version: "0.2.0",
							kind: "busy",
							reason: "An update installation is already running.",
						}),
					);
				expect(s.model).toEqual(
					UpdateBannerModel.InstallFailed({
						version: "0.2.0",
						notes: null,
						reason: "An update installation is already running.",
					}),
				);

				s.send(UpdateBannerMessage.ClickedRetryInstall())
					.expectExact(InstallUpdate)
					.resolve(
						InstallUpdate,
						UpdateBannerMessage.FailedInstallUpdate({
							version: "0.2.0",
							kind: "staleUpdate",
							reason:
								"Version v0.2.0 is no longer queued. Check for updates again.",
						}),
					);
				expect(s.model).toEqual(
					UpdateBannerModel.CheckFailed({
						reason:
							"Version v0.2.0 is no longer queued. Check for updates again.",
					}),
				);

				// Clicking Retry after staleUpdate runs CheckForUpdate, not InstallUpdate.
				s.send(UpdateBannerMessage.ClickedRetryCheck())
					.expectExact(CheckForUpdate)
					.resolve(
						CheckForUpdate,
						UpdateBannerMessage.SucceededCheckForUpdate({
							outcome: UpdateCheckOutcome.UpToDate({ currentVersion: "0.2.0" }),
						}),
					);
				expect(s.model).toEqual(
					UpdateBannerModel.UpToDate({ currentVersion: "0.2.0" }),
				);
			}),
	);

	it.effect(
		"allows dismissing during download and still surfaces a later install failure",
		() =>
			Effect.gen(function* () {
				const s = yield* Story.make(UpdateBannerNoDeps, {});
				s.resolve(
					CheckForUpdate,
					UpdateBannerMessage.SucceededCheckForUpdate({
						outcome: UpdateCheckOutcome.Available({
							version: "0.2.0",
							currentVersion: "0.1.0",
							notes: "Signed auto-updates",
						}),
					}),
				);

				s.send(UpdateBannerMessage.ClickedInstall()).expectExact(InstallUpdate);
				expect(s.subscriptions).toEqual([
					"menu-check",
					'download-progress:"0.2.0"',
				]);

				// Ignore stale progress from another version while InstallUpdate is running.
				s.keepPending(InstallUpdate).send(
					UpdateBannerMessage.ReceivedDownloadProgress({
						version: "0.1.9",
						downloadedBytes: 50,
						totalBytes: 100,
					}),
				);
				expect(s.model).toEqual(
					UpdateBannerModel.Installing({
						version: "0.2.0",
						notes: "Signed auto-updates",
						downloadedBytes: 0,
						totalBytes: null,
					}),
				);

				s.keepPending(InstallUpdate).send(
					UpdateBannerMessage.ReceivedDownloadProgress({
						version: "0.2.0",
						downloadedBytes: 50,
						totalBytes: 100,
					}),
				);
				expect(s.model).toEqual(
					UpdateBannerModel.Installing({
						version: "0.2.0",
						notes: "Signed auto-updates",
						downloadedBytes: 50,
						totalBytes: 100,
					}),
				);

				// Dismiss while download is still running.
				s.keepPending(InstallUpdate).send(UpdateBannerMessage.ClickedDismiss());
				expect(s.model).toEqual(UpdateBannerModel.Idle());

				s.resolve(
					InstallUpdate,
					UpdateBannerMessage.FailedInstallUpdate({
						version: "0.2.0",
						kind: "network",
						reason: "Read timed out",
					}),
				);
				expect(s.model).toEqual(
					UpdateBannerModel.InstallFailed({
						version: "0.2.0",
						notes: null,
						reason: "Read timed out",
					}),
				);

				s.send(UpdateBannerMessage.ClickedRetryInstall())
					.expectExact(InstallUpdate)
					.resolve(
						InstallUpdate,
						UpdateBannerMessage.SucceededInstallUpdate({ version: "0.2.0" }),
					);
				expect(s.model).toEqual(
					UpdateBannerModel.Restarting({ version: "0.2.0" }),
				);
			}),
	);
});

describe("UpdateBanner Scene", () => {
	it.effect(
		"renders nothing during silent startup check, then shows the install banner",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(UpdateBannerNoDeps, {});
				scene
					.expect(HtmlLocator.role("status"))
					.toBeAbsent()
					.resolve(
						CheckForUpdate,
						UpdateBannerMessage.SucceededCheckForUpdate({
							outcome: UpdateCheckOutcome.Available({
								version: "0.2.0",
								currentVersion: "0.1.0",
								notes: "Faster branch lanes",
							}),
						}),
					)
					.expect(HtmlLocator.role("status"))
					.toHaveText(/Canopy v0\.2\.0 is available/u)
					.click(HtmlLocator.role("button", { name: "Later" }))
					.expect(HtmlLocator.role("status"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"starts installation from the banner button, offers Dismiss, and reports restart",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(UpdateBannerNoDeps, {});
				scene
					.resolve(
						CheckForUpdate,
						UpdateBannerMessage.SucceededCheckForUpdate({
							outcome: UpdateCheckOutcome.Available({
								version: "0.2.0",
								currentVersion: "0.1.0",
								notes: null,
							}),
						}),
					)
					.click(HtmlLocator.role("button", { name: "Install and restart" }))
					.expectExact(InstallUpdate)
					.expect(HtmlLocator.role("status"))
					.toHaveText(/Downloading Canopy v0\.2\.0\u2026/u)
					.expect(HtmlLocator.role("button", { name: "Dismiss" }))
					.toExist()
					.resolve(
						InstallUpdate,
						UpdateBannerMessage.SucceededInstallUpdate({ version: "0.2.0" }),
					)
					.expect(HtmlLocator.role("status"))
					.toHaveText("Restarting Canopy to finish updating to v0.2.0\u2026");
			}),
	);
});

const fakeAppUpdaterLayer = Layer.succeed(
	AppUpdater,
	AppUpdater.of({
		checkForUpdate: Effect.succeed(
			UpdateCheckOutcome.Unavailable({
				reason: "unconfigured",
				currentVersion: "0.1.0",
			}),
		),
		installUpdate: (version) =>
			Effect.fail(
				new UpdaterIpcError({
					kind: "installFailed",
					reason: `Cannot write bundle for v${version}`,
				}),
			),
		menuCheckRequests: Stream.empty,
		downloadProgress: Stream.empty,
	}),
);

const commandTestLayer = Layer.merge(
	CheckForUpdate.layer,
	InstallUpdate.layer,
).pipe(Layer.provide(fakeAppUpdaterLayer));

describe("UpdateBanner Commands", () => {
	it.effect(
		"maps check outcomes and install failures into component messages",
		() =>
			Effect.gen(function* () {
				const checkMessage = yield* CheckForUpdate.make({}).effect;
				expect(checkMessage).toEqual(
					UpdateBannerMessage.SucceededCheckForUpdate({
						outcome: UpdateCheckOutcome.Unavailable({
							reason: "unconfigured",
							currentVersion: "0.1.0",
						}),
					}),
				);

				const installMessage = yield* InstallUpdate.make({
					version: "0.2.0",
				}).effect;
				expect(installMessage).toEqual(
					UpdateBannerMessage.FailedInstallUpdate({
						version: "0.2.0",
						kind: "installFailed",
						reason: "Cannot write bundle for v0.2.0",
					}),
				);
			}).pipe(Effect.provide(commandTestLayer)),
	);
});
