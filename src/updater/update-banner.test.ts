import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Story } from "effect/ui/testing";
import {
	CheckForUpdate,
	DismissUpdate,
	InstallUpdate,
	UpdateBannerNoDeps,
} from "./update-banner";
import {
	downloadPercent,
	formatInstallLabel,
	UpdateBannerMessage,
} from "./update-banner-model";
import { UpdateStatus } from "./updater-ipc";

const available = UpdateStatus.Available({
	version: "0.2.0",
	notes: "Faster branch lanes",
});

function installing(downloadedBytes: number, hidden = false) {
	return UpdateStatus.Installing({
		version: "0.2.0",
		downloadedBytes,
		totalBytes: 100,
		hidden,
	});
}

function received(status: UpdateStatus) {
	return UpdateBannerMessage.ReceivedStatus({ status });
}

describe("UpdateBanner Story", () => {
	it.effect("shows the status Rust reports and starts nothing itself", () =>
		Effect.gen(function* () {
			const s = yield* Story.make(UpdateBannerNoDeps, {});
			expect(s.model).toEqual(UpdateStatus.Idle());
			expect(s.subscriptions).toEqual(["status"]);

			s.expectNone().subscription("status", received(installing(10)));
			expect(s.model).toEqual(installing(10));
		}),
	);

	it.effect("installs only the version the banner offers", () =>
		Effect.gen(function* () {
			const s = yield* Story.make(UpdateBannerNoDeps, {});
			s.given(available)
				.send(UpdateBannerMessage.ClickedInstall())
				.expectExact(InstallUpdate.make({ version: "0.2.0" }))
				.resolve(InstallUpdate, Component.noop);
			expect(s.model).toEqual(available);

			s.given(installing(10))
				.send(UpdateBannerMessage.ClickedInstall())
				.expectNone();
		}),
	);

	it.effect(
		"retries a failed check or a distrusted release with a new check, and a network failure with a new download",
		() =>
			Effect.gen(function* () {
				const s = yield* Story.make(UpdateBannerNoDeps, {});
				for (const status of [
					UpdateStatus.CheckFailed({ reason: "Offline" }),
					UpdateStatus.InstallFailed({
						version: "0.2.0",
						reason: "Update signature verification failed (bad key).",
						retry: "check",
					}),
				]) {
					s.given(status)
						.send(UpdateBannerMessage.ClickedRetry())
						.expectExact(CheckForUpdate)
						.resolve(CheckForUpdate, Component.noop);
				}

				s.given(
					UpdateStatus.InstallFailed({
						version: "0.2.0",
						reason: "Read timed out",
						retry: "install",
					}),
				)
					.send(UpdateBannerMessage.ClickedRetry())
					.expectExact(InstallUpdate.make({ version: "0.2.0" }))
					.resolve(InstallUpdate, Component.noop);
			}),
	);

	it.effect("asks Rust to dismiss, so a reloaded window keeps it hidden", () =>
		Effect.gen(function* () {
			const s = yield* Story.make(UpdateBannerNoDeps, {});
			s.given(installing(10))
				.send(UpdateBannerMessage.ClickedDismiss())
				.expectExact(DismissUpdate)
				.resolve(DismissUpdate, Component.noop);
			expect(s.model).toEqual(installing(10));
		}),
	);
});

describe("install progress copy", () => {
	it("keeps the announced label fixed while only the hidden percent moves", () => {
		expect(formatInstallLabel("0.2.0", 10, 100)).toBe(
			"Downloading Canopy v0.2.0…",
		);
		expect(formatInstallLabel("0.2.0", 90, 100)).toBe(
			"Downloading Canopy v0.2.0…",
		);
		expect(formatInstallLabel("0.2.0", 100, 100)).toBe(
			"Installing Canopy v0.2.0 and restarting…",
		);
		expect(downloadPercent(37, 100)).toBe(37);
		expect(downloadPercent(37, null)).toBeNull();
		expect(downloadPercent(100, 100)).toBeNull();
	});
});

describe("UpdateBanner Scene", () => {
	it.effect(
		"renders nothing for a silent check, then offers the update until Later",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(UpdateBannerNoDeps, {});
				scene
					.subscription(
						"status",
						received(UpdateStatus.Checking({ visible: false })),
					)
					.expect(HtmlLocator.role("status"))
					.toBeAbsent()
					.subscription("status", received(available))
					.expect(HtmlLocator.role("status"))
					.toHaveText(/Canopy v0\.2\.0 is available.*Faster branch lanes/u)
					.click(HtmlLocator.role("button", { name: "Later" }))
					.expectExact(DismissUpdate)
					.resolve(DismissUpdate, Component.noop);
			}),
	);

	it.effect(
		"shows download progress, hides a dismissed install and reports the restart",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(UpdateBannerNoDeps, {});
				scene
					.subscription("status", received(installing(37)))
					.expect(HtmlLocator.role("status"))
					.toHaveText(/Downloading Canopy v0\.2\.0… 37%/u)
					.expect(
						HtmlLocator.role("progressbar", {
							name: "Update download progress",
						}),
					)
					.toExist()
					.subscription("status", received(installing(37, true)))
					.expect(HtmlLocator.role("status"))
					.toBeAbsent()
					.subscription(
						"status",
						received(UpdateStatus.Restarting({ version: "0.2.0" })),
					)
					.expect(HtmlLocator.role("status"))
					.toHaveText("Restarting Canopy to finish updating to v0.2.0…");
			}),
	);

	it.effect("reports check and install failures with Retry", () =>
		Effect.gen(function* () {
			const scene = yield* HtmlScene.make(UpdateBannerNoDeps, {});
			scene
				.subscription(
					"status",
					received(UpdateStatus.CheckFailed({ reason: "Offline" })),
				)
				.expect(HtmlLocator.role("alert"))
				.toHaveText(/Update check failed: Offline/u)
				.subscription(
					"status",
					received(
						UpdateStatus.InstallFailed({
							version: "0.2.0",
							reason: "Update signature verification failed (bad key).",
							retry: "check",
						}),
					),
				)
				.expect(HtmlLocator.role("alert"))
				.toHaveText(
					/Could not install Canopy v0\.2\.0: Update signature verification failed \(bad key\)\./u,
				)
				.expect(HtmlLocator.role("button", { name: "Retry" }))
				.toExist();
		}),
	);
});
