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
		currentVersion: Schema.String,
		notes: Schema.NullOr(Schema.String),
	},
	Installing: {
		version: Schema.String,
		notes: Schema.NullOr(Schema.String),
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
		currentVersion: Schema.String,
	},
	CheckFailed: {
		reason: Schema.String,
	},
	InstallFailed: {
		version: Schema.String,
		notes: Schema.NullOr(Schema.String),
		reason: Schema.String,
		retryMode: InstallRetryMode,
	},
});
export type UpdateBannerModel = typeof UpdateBannerModel.Type;

export const UpdateBannerMessage = UiSchema.TaggedEnum({
	ReceivedMenuCheckRequest: {},
	ClickedInstall: {},
	ClickedRetryCheck: {},
	ClickedRetryInstall: {},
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
		kind: UpdaterErrorKind,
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
};

export function formatUnavailableMessage(reason: UnavailableReason): string {
	return UNAVAILABLE_MESSAGES[reason];
}

export function formatInstallLabel(
	version: string,
	downloadedBytes: number,
	totalBytes: number | null,
): string {
	if (totalBytes !== null && totalBytes > 0) {
		if (downloadedBytes >= totalBytes) {
			return `Installing Canopy v${version} and restarting\u2026`;
		}
		const percent = Math.min(
			100,
			Math.round((downloadedBytes / totalBytes) * 100),
		);
		return `Downloading Canopy v${version}\u2026 ${percent}%`;
	}
	return `Downloading Canopy v${version}\u2026`;
}

export function activeInstallingVersion(
	model: UpdateBannerModel,
): string | null {
	return UpdateBannerModel.match(model, {
		Installing: ({ version }) => version,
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
		Installing: (active) => ({
			model: active.hidden
				? UpdateBannerModel.Installing({ ...active, hidden: false })
				: current,
			runCheck: false,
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
		Available: ({ version, currentVersion, notes }) =>
			UpdateBannerModel.Available({ version, currentVersion, notes }),
		UpToDate: ({ currentVersion }) =>
			showQuietOutcomes
				? UpdateBannerModel.UpToDate({ currentVersion })
				: UpdateBannerModel.Idle(),
		Unavailable: ({ reason, currentVersion }) =>
			showQuietOutcomes
				? UpdateBannerModel.Unavailable({ reason, currentVersion })
				: UpdateBannerModel.Idle(),
	});
}

export function resolveCheckOutcome(
	current: UpdateBannerModel,
	outcome: UpdateCheckOutcome,
): UpdateBannerModel {
	return UpdateBannerModel.match(current, {
		Installing: () => current,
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
	return UpdateBannerModel.match(current, {
		Installing: (active) =>
			active.version === version
				? UpdateBannerModel.Restarting({ version })
				: current,
		Idle: () => current,
		CheckFailed: () => current,
		Checking: () => current,
		Available: () => current,
		Restarting: () => current,
		UpToDate: () => current,
		Unavailable: () => current,
		InstallFailed: () => current,
	});
}

export function resolveInstallFailure(
	current: UpdateBannerModel,
	failure: {
		readonly version: string;
		readonly kind: UpdaterErrorKind;
		readonly reason: string;
	},
): UpdateBannerModel {
	const requiresFreshCheck =
		failure.kind === "staleUpdate" ||
		failure.kind === "signatureVerification" ||
		failure.kind === "invalidRelease";

	return UpdateBannerModel.match(current, {
		Installing: (active) =>
			active.version === failure.version
				? UpdateBannerModel.InstallFailed({
						version: failure.version,
						notes: active.notes,
						reason: failure.reason,
						retryMode: requiresFreshCheck ? "check" : "install",
					})
				: current,
		Idle: () => current,
		CheckFailed: () => current,
		Checking: () => current,
		Available: () => current,
		Restarting: () => current,
		UpToDate: () => current,
		Unavailable: () => current,
		InstallFailed: () => current,
	});
}
