import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { PullRequestUnavailableReason } from "../ipc/bindings";
import {
	type PullRequestStateValue,
	readRepositoryPullRequestState,
} from "./pull-request-state";

export interface PullRequestUnavailableNotice {
	readonly repositoryName: string;
	readonly reason: PullRequestUnavailableReason;
	readonly message: string;
	readonly fixCommand: string;
	readonly details: string | null;
}

export function resolveActivePullRequestNotice(
	repositoryId: string,
	repositoryName: string,
	pullRequests: PullRequestStateValue,
	dismissedByRepo: Readonly<Record<string, number>>,
) {
	const entry = readRepositoryPullRequestState(pullRequests, repositoryId);
	if (entry.result === null || entry.result.status !== "unavailable") {
		return null;
	}
	const dismissedRevision = dismissedByRepo[repositoryId] ?? 0;
	if (entry.appliedRevision <= dismissedRevision) {
		return null;
	}
	return {
		repositoryId,
		revision: entry.appliedRevision,
		notice: {
			repositoryName,
			reason: entry.result.reason,
			message: entry.result.message,
			fixCommand: entry.result.fixCommand,
			details: entry.result.details,
		},
	};
}

export function pruneDismissedPrNoticeRevisions(
	dismissed: Readonly<Record<string, number>>,
	openRepositoryIds: ReadonlySet<string>,
): Record<string, number> {
	const next: Record<string, number> = {};
	for (const [id, revision] of Object.entries(dismissed)) {
		if (openRepositoryIds.has(id)) {
			next[id] = revision;
		}
	}
	return next;
}

function warningIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("pr-unavailable-notice-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "14",
			height: "14",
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
 * Non-blocking tab notice shown when `gh` is missing, logged out, or failing
 * so pull request badges stay hidden while git features keep working (AC-049).
 */
export function renderPullRequestUnavailableNotice<Msg>(
	h: Html.H<Msg>,
	notice: PullRequestUnavailableNotice,
	onDismiss: Msg,
): View.Content<Msg> {
	return h.aside
		.class("pr-unavailable-notice")
		.attrs({
			role: "status",
			"aria-live": "polite",
			"data-pr-unavailable-reason": notice.reason,
		})
		.children(
			h.div
				.class("pr-unavailable-notice-body")
				.children(
					h.div
						.class("pr-unavailable-notice-header")
						.children(
							warningIcon(h),
							h.strong
								.class("pr-unavailable-notice-title")
								.children(
									`Pull request status unavailable for ${notice.repositoryName}`,
								),
						),
					h.p.class("pr-unavailable-notice-summary").children(notice.message),
					notice.details !== null
						? h.pre.class("command-error-output").children(notice.details)
						: View.text(""),
					h.p
						.class("pr-unavailable-notice-fix")
						.children(
							"Run in terminal: ",
							h.code.class("command-error-command").children(notice.fixCommand),
						),
				),
			h.button
				.attr("type", "button")
				.class("shell-button", "shell-button-ghost")
				.on("click", onDismiss)
				.children("Dismiss"),
		);
}
