import { Effect, Layer, Schema, Stream } from "effect";
import { Command, Component, Subscription, View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
	activeInstall,
	decideDismiss,
	decideMenuCheck,
	downloadPercent,
	formatInstallLabel,
	formatUnavailableMessage,
	resolveCheckFailure,
	resolveCheckOutcome,
	resolveInstallFailure,
	resolveInstallSuccess,
	UpdateBannerMessage,
	UpdateBannerModel,
} from "./update-banner-model";
import { AppUpdater } from "./updater-ipc";

export class CheckForUpdate extends Command.Service<CheckForUpdate>()(
	"updater/CheckForUpdate",
	{
		args: {},
		success: UpdateBannerMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const updater = yield* AppUpdater;
			return () =>
				updater.checkForUpdate.pipe(
					Effect.match({
						onSuccess: (outcome) =>
							UpdateBannerMessage.SucceededCheckForUpdate({ outcome }),
						onFailure: ({ reason }) =>
							UpdateBannerMessage.FailedCheckForUpdate({ reason }),
					}),
				);
		}),
	);
}

export class InstallUpdate extends Command.Service<InstallUpdate>()(
	"updater/InstallUpdate",
	{
		args: { version: Schema.String },
		success: UpdateBannerMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const updater = yield* AppUpdater;
			return ({ version }) =>
				updater.installUpdate(version).pipe(
					Effect.match({
						onSuccess: () =>
							UpdateBannerMessage.SucceededInstallUpdate({ version }),
						onFailure: ({ kind, reason }) =>
							UpdateBannerMessage.FailedInstallUpdate({
								version,
								kind,
								reason,
							}),
					}),
				);
		}),
	);
}

const menuCheckStream = Stream.unwrap(
	Effect.gen(function* () {
		const updater = yield* AppUpdater;
		return updater.menuCheckRequests.pipe(
			Stream.as(UpdateBannerMessage.ReceivedMenuCheckRequest()),
		);
	}),
);

// The finished event also reaches a reloaded webview, which never gets the
// result of the `install_update` call made by the previous one.
function installEventsStream(expectedVersion: string) {
	return Stream.unwrap(
		Effect.gen(function* () {
			const updater = yield* AppUpdater;
			const downloads = updater.downloadProgress.pipe(
				Stream.filter(({ version }) => version === expectedVersion),
				Stream.map((progress) =>
					UpdateBannerMessage.ReceivedDownloadProgress(progress),
				),
			);
			const finished = updater.installFinished.pipe(
				Stream.filter(({ version }) => version === expectedVersion),
				Stream.map(({ version, failure }) =>
					failure === null
						? UpdateBannerMessage.SucceededInstallUpdate({ version })
						: UpdateBannerMessage.FailedInstallUpdate({
								version,
								kind: failure.kind,
								reason: failure.reason,
							}),
				),
			);
			return Stream.merge(downloads, finished);
		}),
	);
}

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
	model: UpdateBannerModel,
): View.Content<UpdateBannerMessage> {
	return UpdateBannerModel.match(model, {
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
	model: UpdateBannerModel,
	message: UpdateBannerMessage,
}).make({
	init: ($) =>
		$.set(UpdateBannerModel.Checking({ visible: false })).run(
			CheckForUpdate.make({}),
		),
	update: {
		ReceivedMenuCheckRequest: ($) => {
			const next = decideMenuCheck($.model);
			return next.runCheck
				? $.set(next.model).run(CheckForUpdate.make({}))
				: $.set(next.model);
		},
		ClickedRetry: ($) =>
			UpdateBannerModel.match($.model, {
				CheckFailed: () =>
					$.set(UpdateBannerModel.Checking({ visible: true })).run(
						CheckForUpdate.make({}),
					),
				InstallFailed: ({ version, retryMode }) =>
					retryMode === "check"
						? $.set(UpdateBannerModel.Checking({ visible: true })).run(
								CheckForUpdate.make({}),
							)
						: $.set(
								UpdateBannerModel.Installing({
									version,
									downloadedBytes: 0,
									totalBytes: null,
									hidden: false,
								}),
							).run(InstallUpdate.make({ version })),
				Idle: () => $.model,
				Checking: () => $.model,
				Available: () => $.model,
				Installing: () => $.model,
				Restarting: () => $.model,
				UpToDate: () => $.model,
				Unavailable: () => $.model,
			}),
		ClickedInstall: ($) =>
			UpdateBannerModel.match($.model, {
				Available: ({ version }) =>
					$.set(
						UpdateBannerModel.Installing({
							version,
							downloadedBytes: 0,
							totalBytes: null,
							hidden: false,
						}),
					).run(InstallUpdate.make({ version })),
				Idle: () => $.model,
				Checking: () => $.model,
				Installing: () => $.model,
				Restarting: () => $.model,
				UpToDate: () => $.model,
				Unavailable: () => $.model,
				CheckFailed: () => $.model,
				InstallFailed: () => $.model,
			}),
		ClickedDismiss: ($) => $.set(decideDismiss($.model)),
		ReceivedDownloadProgress: ($, { version, downloadedBytes, totalBytes }) => {
			const active = activeInstall($.model);
			return active?.version === version
				? $.set(
						UpdateBannerModel.Installing({
							...active,
							downloadedBytes,
							totalBytes,
						}),
					)
				: $.model;
		},
		SucceededCheckForUpdate: ($, { outcome }) =>
			$.set(resolveCheckOutcome($.model, outcome)),
		FailedCheckForUpdate: ($, { reason }) =>
			$.set(resolveCheckFailure($.model, reason)),
		SucceededInstallUpdate: ($, { version }) =>
			$.set(resolveInstallSuccess($.model, version)),
		FailedInstallUpdate: ($, failure) =>
			$.set(resolveInstallFailure($.model, failure)),
	},
	subscriptions: ({ model }) => {
		const installing = activeInstall(model);
		return [
			Subscription.make("menu-check", menuCheckStream),
			installing !== null &&
				Subscription.make("install", installing.version, installEventsStream),
		];
	},
	view: renderBanner,
});

export const UpdateBanner = UpdateBannerNoDeps.pipe(
	Component.provide(
		Layer.merge(CheckForUpdate.layer, InstallUpdate.layer).pipe(
			Layer.provideMerge(AppUpdater.layerTauri),
		),
	),
);
