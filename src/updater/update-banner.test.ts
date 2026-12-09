import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Stream } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Story } from "effect/ui/testing";
import {
	CheckForUpdate,
	InstallUpdate,
	UpdateBannerNoDeps,
} from "./update-banner";
import {
	downloadPercent,
	formatInstallLabel,
	UpdateBannerMessage,
	UpdateBannerModel,
} from "./update-banner-model";
import { AppUpdater, UpdateCheckOutcome, UpdaterIpcError } from "./updater-ipc";

describe("UpdateBanner Story", () => {
	it.effect(
		"checks silently at startup and stays quiet when up to date or offline",
		() =>
			Effect.gen(function* () {
				const s = yield* Story.make(UpdateBannerNoDeps, {});
				expect(s.model).toEqual(UpdateBannerModel.Checking({ visible: false }));
				expect(s.subscriptions).toEqual(["menu-check"]);

				s.expectExact(CheckForUpdate).resolve(
					CheckForUpdate,
					UpdateBannerMessage.SucceededCheckForUpdate({
						outcome: UpdateCheckOutcome.UpToDate({ currentVersion: "0.1.0" }),
					}),
				);
				expect(s.model).toEqual(UpdateBannerModel.Idle());

				s.given(UpdateBannerModel.Checking({ visible: false })).send(
					UpdateBannerMessage.FailedCheckForUpdate({
						reason: "Offline",
					}),
				);
				expect(s.model).toEqual(UpdateBannerModel.Idle());
			}),
	);

	it.effect(
		"shows the running install again when a reloaded window checks during it",
		() =>
			Effect.gen(function* () {
				const s = yield* Story.make(UpdateBannerNoDeps, {});
				s.expectExact(CheckForUpdate).resolve(
					CheckForUpdate,
					UpdateBannerMessage.SucceededCheckForUpdate({
						outcome: UpdateCheckOutcome.Installing({
							version: "0.2.0",
							currentVersion: "0.1.0",
						}),
					}),
				);
				expect(s.model).toEqual(
					UpdateBannerModel.Installing({
						version: "0.2.0",
						downloadedBytes: 0,
						totalBytes: null,
						hidden: false,
					}),
				);
				expect(s.subscriptions).toContain('install:"0.2.0"');

				// The finished event was missed: the menu check finds no install running.
				s.send(UpdateBannerMessage.ReceivedMenuCheckRequest())
					.expectExact(CheckForUpdate)
					.resolve(
						CheckForUpdate,
						UpdateBannerMessage.SucceededCheckForUpdate({
							outcome: UpdateCheckOutcome.Available({
								version: "0.2.0",
								currentVersion: "0.1.0",
								notes: null,
							}),
						}),
					);
				expect(s.model).toEqual(
					UpdateBannerModel.Available({ version: "0.2.0", notes: null }),
				);
			}),
	);

	it.effect(
		"reveals an in-flight check when the menu item is clicked, even after dismissal",
		() =>
			Effect.gen(function* () {
				const s = yield* Story.make(UpdateBannerNoDeps, {});
				s.expectExact(CheckForUpdate)
					.keepPending(CheckForUpdate)
					.send(UpdateBannerMessage.ReceivedMenuCheckRequest());

				expect(s.model).toEqual(UpdateBannerModel.Checking({ visible: true }));
				expect(s.pending.length).toBe(1);

				s.keepPending(CheckForUpdate).send(
					UpdateBannerMessage.ClickedDismiss(),
				);
				expect(s.model).toEqual(UpdateBannerModel.Checking({ visible: false }));

				s.keepPending(CheckForUpdate).send(
					UpdateBannerMessage.ReceivedMenuCheckRequest(),
				);
				expect(s.model).toEqual(UpdateBannerModel.Checking({ visible: true }));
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
		"recovers from busy errors and refreshes release metadata on staleUpdate or signatureVerification",
		() =>
			Effect.gen(function* () {
				const s = yield* Story.make(UpdateBannerNoDeps, {});
				s.resolve(
					CheckForUpdate,
					UpdateBannerMessage.FailedCheckForUpdate({
						reason: "An update check is already running.",
					}),
				);
				expect(s.model).toEqual(UpdateBannerModel.Idle());

				s.send(UpdateBannerMessage.ReceivedMenuCheckRequest())
					.expectExact(CheckForUpdate)
					.resolve(
						CheckForUpdate,
						UpdateBannerMessage.FailedCheckForUpdate({
							reason: "An update installation is already running.",
						}),
					);
				expect(s.model).toEqual(
					UpdateBannerModel.CheckFailed({
						reason: "An update installation is already running.",
					}),
				);

				for (const kind of [
					"staleUpdate",
					"signatureVerification",
					"invalidRelease",
				] as const) {
					s.given(
						UpdateBannerModel.Available({
							version: "0.2.0",
							notes: null,
						}),
					)
						.send(UpdateBannerMessage.ClickedInstall())
						.expectExact(InstallUpdate)
						.resolve(
							InstallUpdate,
							UpdateBannerMessage.FailedInstallUpdate({
								version: "0.2.0",
								kind,
								reason: `Failure (${kind})`,
							}),
						);
					expect(s.model).toEqual(
						UpdateBannerModel.InstallFailed({
							version: "0.2.0",
							reason: `Failure (${kind})`,
							retryMode: "check",
						}),
					);

					// The queued release is no longer trusted, so Retry re-checks instead of reinstalling.
					s.send(UpdateBannerMessage.ClickedRetry())
						.expectExact(CheckForUpdate)
						.resolve(
							CheckForUpdate,
							UpdateBannerMessage.SucceededCheckForUpdate({
								outcome: UpdateCheckOutcome.UpToDate({
									currentVersion: "0.2.0",
								}),
							}),
						);
					expect(s.model).toEqual(
						UpdateBannerModel.UpToDate({ currentVersion: "0.2.0" }),
					);
				}
			}),
	);

	it.effect(
		"keeps progress tracking and reveals live download on menu click when dismissed during install",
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
				expect(s.subscriptions).toEqual(["menu-check", 'install:"0.2.0"']);

				s.keepPending(InstallUpdate).send(UpdateBannerMessage.ClickedDismiss());
				expect(s.model).toEqual(
					UpdateBannerModel.Installing({
						version: "0.2.0",
						downloadedBytes: 0,
						totalBytes: null,
						hidden: true,
					}),
				);
				expect(s.subscriptions).toEqual(["menu-check", 'install:"0.2.0"']);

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
						downloadedBytes: 50,
						totalBytes: 100,
						hidden: true,
					}),
				);

				s.keepPending(InstallUpdate)
					.send(UpdateBannerMessage.ReceivedMenuCheckRequest())
					.expectExact(InstallUpdate, CheckForUpdate)
					.resolve(
						CheckForUpdate,
						UpdateBannerMessage.SucceededCheckForUpdate({
							outcome: UpdateCheckOutcome.Installing({
								version: "0.2.0",
								currentVersion: "0.1.0",
							}),
						}),
					);
				expect(s.model).toEqual(
					UpdateBannerModel.Installing({
						version: "0.2.0",
						downloadedBytes: 50,
						totalBytes: 100,
						hidden: false,
					}),
				);
				expect(s.pending.length).toBe(1);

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
						reason: "Read timed out",
						retryMode: "install",
					}),
				);

				s.send(UpdateBannerMessage.ClickedRetry())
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

describe("install progress copy", () => {
	it("keeps the announced label fixed while only the hidden percent moves", () => {
		expect(formatInstallLabel("0.2.0", 10, 100)).toBe(
			"Downloading Canopy v0.2.0\u2026",
		);
		expect(formatInstallLabel("0.2.0", 90, 100)).toBe(
			"Downloading Canopy v0.2.0\u2026",
		);
		expect(formatInstallLabel("0.2.0", 100, 100)).toBe(
			"Installing Canopy v0.2.0 and restarting\u2026",
		);
		expect(downloadPercent(37, 100)).toBe(37);
		expect(downloadPercent(37, null)).toBeNull();
		expect(downloadPercent(100, 100)).toBeNull();
	});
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
		"starts installation from the banner button, hides on Dismiss, and reports restart",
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
					.keepPending(InstallUpdate)
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expect(HtmlLocator.role("status"))
					.toBeAbsent()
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
		installFinished: Stream.empty,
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
