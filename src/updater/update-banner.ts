import { Effect, Layer, Schema, Stream } from "effect";
import { Command, Component, Subscription, View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
	downloadPercent,
	formatInstallLabel,
	formatUnavailableMessage,
	UpdateBannerMessage,
} from "./update-banner-model";
import { AppUpdater, UpdateStatus } from "./updater-ipc";

// Fire-and-forget: Rust reports what each one did as a status change.
export class CheckForUpdate extends Command.Service<CheckForUpdate>()(
	"updater/CheckForUpdate",
	{ args: {} },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const updater = yield* AppUpdater;
			return () => updater.checkForUpdate;
		}),
	);
}

export class InstallUpdate extends Command.Service<InstallUpdate>()(
	"updater/InstallUpdate",
	{ args: { version: Schema.String } },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const updater = yield* AppUpdater;
			return ({ version }) => updater.installUpdate(version);
		}),
	);
}

export class DismissUpdate extends Command.Service<DismissUpdate>()(
	"updater/DismissUpdate",
	{ args: {} },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const updater = yield* AppUpdater;
			return () => updater.dismissUpdate;
		}),
	);
}

const statusStream = Stream.unwrap(
	Effect.gen(function* () {
		const updater = yield* AppUpdater;
		return updater.statusChanges.pipe(
			Stream.map((status) => UpdateBannerMessage.ReceivedStatus({ status })),
		);
	}),
);

function dismissButton(h: Html.H<UpdateBannerMessage>, label = "Dismiss") {
	return h.button
		.attr("type", "button")
		.class("update-button", "update-button-ghost")
		.on("click", UpdateBannerMessage.ClickedDismiss())
		.children(label);
}

function statusNotice(h: Html.H<UpdateBannerMessage>, text: string) {
	return h.aside
		.class("update-banner")
		.attrs({ role: "status", "aria-live": "polite" })
		.children(
			h.span.class("update-banner-copy").children(text),
			h.div.class("update-banner-actions").children(dismissButton(h)),
		);
}

function errorNotice(h: Html.H<UpdateBannerMessage>, text: string) {
	return h.aside
		.class("update-banner", "update-banner-error")
		.attr("role", "alert")
		.children(
			h.span.class("update-banner-copy").children(text),
			h.div
				.class("update-banner-actions")
				.children(
					h.button
						.attr("type", "button")
						.class("update-button", "update-button-primary")
						.on("click", UpdateBannerMessage.ClickedRetry())
						.children("Retry"),
					dismissButton(h),
				),
		);
}

function renderBanner(
	h: Html.H<UpdateBannerMessage>,
	status: UpdateStatus,
): View.Content<UpdateBannerMessage> {
	return UpdateStatus.match(status, {
		Idle: () => View.text(""),
		Checking: ({ visible }) =>
			visible ? statusNotice(h, "Checking for updates\u2026") : View.text(""),
		Available: ({ version, notes }) =>
			h.aside
				.class("update-banner", "update-banner-accent")
				.attrs({ role: "status", "aria-live": "polite" })
				.children(
					h.div
						.class("update-banner-copy")
						.children(
							h.strong(`Canopy v${version} is available`),
							notes !== null &&
								h.span.class("update-banner-notes").children(notes),
						),
					h.div
						.class("update-banner-actions")
						.children(
							h.button
								.attr("type", "button")
								.class("update-button", "update-button-primary")
								.on("click", UpdateBannerMessage.ClickedInstall())
								.children("Install and restart"),
							dismissButton(h, "Later"),
						),
				),
		Installing: ({ version, downloadedBytes, totalBytes, hidden }) => {
			const percent = downloadPercent(downloadedBytes, totalBytes);
			return hidden
				? View.text("")
				: h.aside
						.class("update-banner", "update-banner-accent")
						.attrs({ role: "status", "aria-live": "polite" })
						.children(
							h.span.class("update-banner-copy").children(
								formatInstallLabel(version, downloadedBytes, totalBytes),
								// Screen readers get the value from the labelled <progress> instead.
								percent !== null &&
									h.span.attr("aria-hidden", "true").children(` ${percent}%`),
							),
							h.div.class("update-banner-actions").children(
								totalBytes !== null &&
									totalBytes > 0 &&
									h.progress.class("update-progress").attrs({
										"aria-label": "Update download progress",
										max: String(totalBytes),
										value: String(Math.min(downloadedBytes, totalBytes)),
									}),
								dismissButton(h),
							),
						);
		},
		Restarting: ({ version }) =>
			h.aside
				.class("update-banner", "update-banner-accent")
				.attrs({ role: "status", "aria-live": "polite" })
				.children(
					h.span
						.class("update-banner-copy")
						.children(
							`Restarting Canopy to finish updating to v${version}\u2026`,
						),
				),
		UpToDate: ({ currentVersion }) =>
			statusNotice(h, `Canopy v${currentVersion} is up to date.`),
		Unavailable: ({ reason }) =>
			statusNotice(h, formatUnavailableMessage(reason)),
		CheckFailed: ({ reason }) =>
			errorNotice(h, `Update check failed: ${reason}`),
		InstallFailed: ({ version, reason }) =>
			errorNotice(h, `Could not install Canopy v${version}: ${reason}`),
	});
}

export const UpdateBannerNoDeps = Html.component({
	name: "UpdateBanner",
	model: UpdateStatus,
	message: UpdateBannerMessage,
}).make({
	init: () => UpdateStatus.Idle(),
	update: {
		ReceivedStatus: (_, { status }) => status,
		ClickedInstall: ($) =>
			UpdateStatus.match($.model, {
				Available: ({ version }) => $.run(InstallUpdate.make({ version })),
				Idle: () => $.model,
				Checking: () => $.model,
				UpToDate: () => $.model,
				Unavailable: () => $.model,
				CheckFailed: () => $.model,
				Installing: () => $.model,
				Restarting: () => $.model,
				InstallFailed: () => $.model,
			}),
		ClickedRetry: ($) =>
			UpdateStatus.match($.model, {
				CheckFailed: () => $.run(CheckForUpdate.make({})),
				InstallFailed: ({ version, retry }) =>
					retry === "check"
						? $.run(CheckForUpdate.make({}))
						: $.run(InstallUpdate.make({ version })),
				Idle: () => $.model,
				Checking: () => $.model,
				Available: () => $.model,
				UpToDate: () => $.model,
				Unavailable: () => $.model,
				Installing: () => $.model,
				Restarting: () => $.model,
			}),
		ClickedDismiss: ($) => $.run(DismissUpdate.make({})),
	},
	subscriptions: () => [Subscription.make("status", statusStream)],
	view: renderBanner,
});

export const UpdateBanner = UpdateBannerNoDeps.pipe(
	Component.provide(
		Layer.mergeAll(
			CheckForUpdate.layer,
			InstallUpdate.layer,
			DismissUpdate.layer,
		).pipe(Layer.provideMerge(AppUpdater.layerTauri)),
	),
);
