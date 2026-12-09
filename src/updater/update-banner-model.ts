import { UiSchema } from "effect/ui";
import { type UnavailableReason, UpdateStatus } from "./updater-ipc";

export const UpdateBannerMessage = UiSchema.TaggedEnum({
	ReceivedStatus: { status: UpdateStatus },
	ClickedInstall: {},
	ClickedRetry: {},
	ClickedDismiss: {},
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
