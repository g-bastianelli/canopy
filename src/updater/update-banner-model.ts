import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import {
	UnavailableReason,
	UpdateCheckOutcome,
	UpdaterErrorKind,
} from "./updater-ipc";

const InstallRetryMode = Schema.Literals(["install", "check"]);

export const UpdateBannerModel = UiSchema.TaggedEnum({
	Idle: {},
	Checking: {
		visible: Schema.Boolean,
	},
	Available: {
		version: Schema.String,
		notes: Schema.NullOr(Schema.String),
	},
	Installing: {
		version: Schema.String,
		downloadedBytes: Schema.Finite,
		totalBytes: Schema.NullOr(Schema.Finite),
		hidden: Schema.Boolean,
	},
	Restarting: {
		version: Schema.String,
	},
	UpToDate: {
		currentVersion: Schema.String,
	},
	Unavailable: {
		reason: UnavailableReason,
	},
	CheckFailed: {
		reason: Schema.String,
	},
	InstallFailed: {
		version: Schema.String,
		reason: Schema.String,
		retryMode: InstallRetryMode,
	},
});
export type UpdateBannerModel = typeof UpdateBannerModel.Type;

export const UpdateBannerMessage = UiSchema.TaggedEnum({
	ReceivedMenuCheckRequest: {},
	ClickedInstall: {},
	ClickedRetry: {},
	ClickedDismiss: {},
	ReceivedDownloadProgress: {
		version: Schema.String,
		downloadedBytes: Schema.Finite,
		totalBytes: Schema.NullOr(Schema.Finite),
	},
	SucceededCheckForUpdate: {
		outcome: UpdateCheckOutcome,
	},
	FailedCheckForUpdate: {
		reason: Schema.String,
	},
	SucceededInstallUpdate: {
		version: Schema.String,
	},
	FailedInstallUpdate: {
		version: Schema.String,
		kind: UpdaterErrorKind,
		reason: Schema.String,
	},
});
export type UpdateBannerMessage = typeof UpdateBannerMessage.Type;

const UNAVAILABLE_MESSAGES: Record<UnavailableReason, string> = {
	unconfigured: "Automatic updates are not configured in this build.",
	notBundled: "Updates can only be checked from a packaged Canopy.app bundle.",
	readOnlyLocation:
		"Canopy is running from a read-only location such as its disk image. Move it to the Applications folder to install updates.",
};

export function formatUnavailableMessage(reason: UnavailableReason): string {
	return UNAVAILABLE_MESSAGES[reason];
}

// The banner is a live region, so its announced text changes only with the phase.
export function formatInstallLabel(
	version: string,
	downloadedBytes: number,
	totalBytes: number | null,
): string {
	return totalBytes !== null && totalBytes > 0 && downloadedBytes >= totalBytes
		? `Installing Canopy v${version} and restarting\u2026`
		: `Downloading Canopy v${version}\u2026`;
}

export function downloadPercent(
	downloadedBytes: number,
	totalBytes: number | null,
): number | null {
	if (totalBytes === null || totalBytes <= 0 || downloadedBytes >= totalBytes) {
		return null;
	}
	return Math.min(100, Math.round((downloadedBytes / totalBytes) * 100));
}

export function activeInstall(
	model: UpdateBannerModel,
): Extract<UpdateBannerModel, { readonly _tag: "Installing" }> | null {
	return UpdateBannerModel.match(model, {
		Installing: (installing) => installing,
		Idle: () => null,
		Checking: () => null,
		Available: () => null,
		Restarting: () => null,
		UpToDate: () => null,
		Unavailable: () => null,
		CheckFailed: () => null,
		InstallFailed: () => null,
	});
}

export function decideMenuCheck(current: UpdateBannerModel): {
	readonly model: UpdateBannerModel;
	readonly runCheck: boolean;
} {
	const startManualCheck = {
		model: UpdateBannerModel.Checking({ visible: true }),
		runCheck: true,
	};
	return UpdateBannerModel.match(current, {
		Checking: () => ({
			model: UpdateBannerModel.Checking({ visible: true }),
			runCheck: false,
		}),
		// The check answers at once while installing, and frees a banner restored
		// after a reload that missed its install's finished event.
		Installing: (active) => ({
			model: active.hidden
				? UpdateBannerModel.Installing({ ...active, hidden: false })
				: current,
			runCheck: true,
		}),
		Restarting: () => ({ model: current, runCheck: false }),
		Idle: () => startManualCheck,
		Available: () => startManualCheck,
		UpToDate: () => startManualCheck,
		Unavailable: () => startManualCheck,
		CheckFailed: () => startManualCheck,
		InstallFailed: () => startManualCheck,
	});
}

export function decideDismiss(current: UpdateBannerModel): UpdateBannerModel {
	return UpdateBannerModel.match(current, {
		Restarting: () => current,
		Idle: () => current,
		Checking: ({ visible }) =>
			visible ? UpdateBannerModel.Checking({ visible: false }) : current,
		Installing: (active) =>
			active.hidden
				? current
				: UpdateBannerModel.Installing({ ...active, hidden: true }),
		Available: () => UpdateBannerModel.Idle(),
		UpToDate: () => UpdateBannerModel.Idle(),
		Unavailable: () => UpdateBannerModel.Idle(),
		CheckFailed: () => UpdateBannerModel.Idle(),
		InstallFailed: () => UpdateBannerModel.Idle(),
	});
}

function outcomeToBannerModel(
	outcome: UpdateCheckOutcome,
	showQuietOutcomes: boolean,
): UpdateBannerModel {
	return UpdateCheckOutcome.match(outcome, {
		Available: ({ version, notes }) =>
			UpdateBannerModel.Available({ version, notes }),
		UpToDate: ({ currentVersion }) =>
			showQuietOutcomes
				? UpdateBannerModel.UpToDate({ currentVersion })
				: UpdateBannerModel.Idle(),
		Unavailable: ({ reason }) =>
			showQuietOutcomes
				? UpdateBannerModel.Unavailable({ reason })
				: UpdateBannerModel.Idle(),
		Installing: ({ version }) =>
			UpdateBannerModel.Installing({
				version,
				downloadedBytes: 0,
				totalBytes: null,
				hidden: false,
			}),
	});
}

export function resolveCheckOutcome(
	current: UpdateBannerModel,
	outcome: UpdateCheckOutcome,
): UpdateBannerModel {
	return UpdateBannerModel.match(current, {
		Installing: () =>
			UpdateCheckOutcome.match(outcome, {
				Installing: () => current,
				Available: () => outcomeToBannerModel(outcome, true),
				UpToDate: () => outcomeToBannerModel(outcome, true),
				Unavailable: () => outcomeToBannerModel(outcome, true),
			}),
		Restarting: () => current,
		Checking: ({ visible }) => outcomeToBannerModel(outcome, visible),
		Idle: () => outcomeToBannerModel(outcome, false),
		Available: () => outcomeToBannerModel(outcome, false),
		UpToDate: () => outcomeToBannerModel(outcome, true),
		Unavailable: () => outcomeToBannerModel(outcome, true),
		CheckFailed: () => outcomeToBannerModel(outcome, true),
		InstallFailed: () => outcomeToBannerModel(outcome, true),
	});
}

export function resolveCheckFailure(
	current: UpdateBannerModel,
	reason: string,
): UpdateBannerModel {
	return UpdateBannerModel.match(current, {
		Installing: () => current,
		Restarting: () => current,
		Checking: ({ visible }) =>
			visible
				? UpdateBannerModel.CheckFailed({ reason })
				: UpdateBannerModel.Idle(),
		Idle: () => UpdateBannerModel.Idle(),
		Available: () => current,
		UpToDate: () => UpdateBannerModel.CheckFailed({ reason }),
		Unavailable: () => UpdateBannerModel.CheckFailed({ reason }),
		CheckFailed: () => UpdateBannerModel.CheckFailed({ reason }),
		InstallFailed: () => current,
	});
}

export function resolveInstallSuccess(
	current: UpdateBannerModel,
	version: string,
): UpdateBannerModel {
	return activeInstall(current)?.version === version
		? UpdateBannerModel.Restarting({ version })
		: current;
}

// The queued release is no longer trusted after these, so Retry checks again.
const REQUIRES_FRESH_CHECK: Readonly<Record<UpdaterErrorKind, boolean>> = {
	staleUpdate: true,
	signatureVerification: true,
	invalidRelease: true,
	busy: false,
	network: false,
	installFailed: false,
	protocol: false,
};

export function resolveInstallFailure(
	current: UpdateBannerModel,
	failure: {
		readonly version: string;
		readonly kind: UpdaterErrorKind;
		readonly reason: string;
	},
): UpdateBannerModel {
	return activeInstall(current)?.version === failure.version
		? UpdateBannerModel.InstallFailed({
				version: failure.version,
				reason: failure.reason,
				retryMode: REQUIRES_FRESH_CHECK[failure.kind] ? "check" : "install",
			})
		: current;
}
