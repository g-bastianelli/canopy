import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { CommandError } from "../ipc/bindings";

export interface CommandErrorDescription {
	readonly action: string;
	readonly summary: string;
	readonly lockPath: string | null;
	readonly output: string | null;
	readonly command: string | null;
}

function assertNever(value: never): never {
	throw new Error(`Unexpected failure class: ${JSON.stringify(value)}`);
}

function nonEmptyOrNull(value: string | null): string | null {
	if (value === null) return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/**
 * Formats a backend `CommandError` for display in the context of the action
 * that triggered it, matching `failureClass` exhaustively (AC-070, AC-093).
 */
export function describeCommandError(
	action: string,
	error: CommandError,
): CommandErrorDescription {
	const rawOutput = nonEmptyOrNull(error.output);
	const command = nonEmptyOrNull(error.command);

	switch (error.failureClass.kind) {
		case "IndexLocked": {
			return {
				action,
				summary:
					"Another git process is running. Canopy leaves the lock file untouched.",
				lockPath: error.failureClass.lockPath,
				output: rawOutput,
				command,
			};
		}
		case "CheckoutBlockedByLocalChanges": {
			const summary =
				nonEmptyOrNull(error.message) ??
				"Checkout blocked by uncommitted changes.";
			const output =
				rawOutput !== null && rawOutput !== summary ? rawOutput : null;
			return {
				action,
				summary,
				lockPath: null,
				output,
				command,
			};
		}
		case "DivergentPullWithoutStrategy": {
			const summary =
				nonEmptyOrNull(error.message) ??
				`Branch ${error.failureClass.branch} and ${error.failureClass.upstream} have diverged and no pull strategy is configured.`;
			const output =
				rawOutput !== null && rawOutput !== summary ? rawOutput : null;
			return {
				action,
				summary,
				lockPath: null,
				output,
				command,
			};
		}
		case "PushRejected": {
			const summary =
				nonEmptyOrNull(error.message) ??
				`Push of ${error.failureClass.branch} to ${error.failureClass.remote} (${error.failureClass.upstream}) was rejected.`;
			const output =
				rawOutput !== null && rawOutput !== summary ? rawOutput : null;
			return {
				action,
				summary,
				lockPath: null,
				output,
				command,
			};
		}
		case "Other": {
			const summary = nonEmptyOrNull(error.message) ?? `${action} failed.`;
			const output =
				rawOutput !== null && rawOutput !== summary ? rawOutput : null;
			return {
				action,
				summary,
				lockPath: null,
				output,
				command,
			};
		}
		default: {
			return assertNever(error.failureClass);
		}
	}
}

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

/**
 * Shared command-error surface (AC-093): renders git's error output and
 * equivalent command in the context of the failed action with no automatic retry.
 */
export function renderCommandErrorNotice<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly action: string;
		readonly error: CommandError;
		readonly note?: string;
		readonly onDismiss?: Msg;
		readonly retry?: { readonly label: string; readonly onRetry: Msg };
	},
): View.Content<Msg> {
	const described = describeCommandError(options.action, options.error);
	const note = nonEmptyOrNull(options.note ?? null);

	return h.aside
		.class("command-error")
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
					note !== null
						? h.p.class("command-error-note").children(note)
						: View.text(""),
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
									"Command: ",
									h.code
										.class("command-error-command")
										.children(described.command),
								)
						: View.text(""),
				),
			h.div
				.class("command-error-actions")
				.children(
					options.retry !== undefined
						? h.button
								.attr("type", "button")
								.class("shell-button", "shell-button-secondary")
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
