import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { describeCommandError } from "../components";
import type { CommandError } from "../ipc/bindings";

function dangerIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("command-error-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "16",
			height: "16",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.circle.attrs({
				cx: "8",
				cy: "8",
				r: "6.5",
				stroke: "currentColor",
				"stroke-width": "1.4",
			}),
			h.path.attrs({
				d: "M8 4.6v4.1M8 11.2v.2",
				stroke: "currentColor",
				"stroke-width": "1.6",
				"stroke-linecap": "round",
			}),
		);
}

export function syncWarningIcon<Msg>(
	h: Html.H<Msg>,
	className: string,
	size = 13,
) {
	return h.svg
		.class(className)
		.attrs({
			viewBox: "0 0 16 16",
			width: String(size),
			height: String(size),
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M8 2.2 14.2 13H1.8L8 2.2Z",
				stroke: "currentColor",
				"stroke-width": "1.4",
				"stroke-linejoin": "round",
			}),
			h.path.attrs({
				d: "M8 6.2v3.3M8 11.4v.2",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
			}),
		);
}

/**
 * Reusable failure report for sync operations (AC-046: Fetch, Pull, Push,
 * remote branch delete). Ends without waiting for input and shows git's
 * message together with the equivalent git command to run in a terminal.
 */
export function renderSyncFailureReport<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly action: string;
		readonly error: CommandError;
		readonly onDismiss?: Msg;
		readonly retry?: {
			readonly label: string;
			readonly onRetry: Msg;
			readonly disabled?: boolean;
		};
	},
): View.Content<Msg> {
	const described = describeCommandError(options.action, options.error);

	return h.aside
		.class("command-error", "sync-error-report")
		.attrs({ role: "alert", "aria-live": "assertive" })
		.children(
			h.div
				.class("command-error-body")
				.children(
					h.div
						.class("command-error-header")
						.children(
							dangerIcon(h),
							h.strong
								.class("command-error-title")
								.children(`${described.action} failed`),
						),
					h.p.class("command-error-summary").children(described.summary),
					described.lockPath !== null
						? h.p
								.class("command-error-lock")
								.children(
									"Lock file: ",
									h.code
										.class("command-error-command")
										.children(described.lockPath),
								)
						: View.text(""),
					described.output !== null
						? h.pre.class("command-error-output").children(described.output)
						: View.text(""),
					described.command !== null
						? h.p
								.class("command-error-meta")
								.children(
									"Run in terminal: ",
									h.code
										.class("command-error-command")
										.children(described.command),
								)
						: View.text(""),
				),
			h.div.class("command-error-actions").children(
				options.retry !== undefined
					? h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-secondary")
							.disabled(options.retry.disabled ?? false)
							.on("click", options.retry.onRetry)
							.children(options.retry.label)
					: View.text(""),
				options.onDismiss !== undefined
					? h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", options.onDismiss)
							.children("Dismiss")
					: View.text(""),
			),
		);
}

/**
 * Non-blocking inline notice shown when the user inspects a failed automatic
 * fetch on a tab (AC-040: never opens a dialog; retried at the next interval).
 */
export function renderAutoFetchFailureNotice<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly repositoryName: string;
		readonly error: CommandError;
		readonly onDismiss: Msg;
	},
): View.Content<Msg> {
	const described = describeCommandError("Automatic fetch", options.error);

	return h.aside
		.class("auto-fetch-notice")
		.attrs({ role: "status", "aria-live": "polite" })
		.children(
			h.div
				.class("auto-fetch-notice-body")
				.children(
					h.div
						.class("auto-fetch-notice-header")
						.children(
							syncWarningIcon(h, "auto-fetch-notice-icon", 14),
							h.strong
								.class("auto-fetch-notice-title")
								.children(
									`Automatic fetch failed for ${options.repositoryName}`,
								),
						),
					h.p.class("auto-fetch-notice-summary").children(described.summary),
					described.output !== null
						? h.pre.class("command-error-output").children(described.output)
						: View.text(""),
					h.p
						.class("auto-fetch-notice-hint")
						.children(
							"Will retry automatically at the next 5-minute interval.",
						),
				),
			h.button
				.attr("type", "button")
				.class("shell-button", "shell-button-ghost")
				.on("click", options.onDismiss)
				.children("Dismiss"),
		);
}
