import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type {
	PendingDiscard,
	PendingDiscardMode,
} from "./working-copy-panel-model";

const MAX_LISTED_DISCARD_PATHS = 5;

export interface DiscardConfirmationSummary {
	readonly title: string;
	readonly confirmLabel: string;
	readonly trackedCount: number;
	readonly untrackedCount: number;
	readonly untrackedSummary: string;
	readonly trackedSummary: string | null;
	readonly visibleTargets: ReadonlyArray<PendingDiscard["targets"][number]>;
	readonly remainingCount: number;
}

function assertNeverMode(value: never): never {
	throw new Error(`Unexpected discard mode: ${JSON.stringify(value)}`);
}

function formatUntrackedDeletionSummary(untrackedCount: number): string {
	if (untrackedCount === 0) {
		return "0 untracked files will be deleted.";
	}
	if (untrackedCount === 1) {
		return "1 untracked file will be permanently deleted, along with any empty directories it leaves behind.";
	}
	return `${untrackedCount} untracked files will be permanently deleted, along with any empty directories they leave behind.`;
}

function formatTrackedRestoreSummary(trackedCount: number): string | null {
	if (trackedCount === 0) {
		return null;
	}
	if (trackedCount === 1) {
		return "1 tracked file will return to its index version. Staged changes are kept.";
	}
	return `${trackedCount} tracked files will return to their index version. Staged changes are kept.`;
}

function resolveTitleAndAction(
	mode: PendingDiscardMode,
	totalCount: number,
): { readonly title: string; readonly confirmLabel: string } {
	switch (mode) {
		case "single": {
			return {
				title: "Discard unstaged changes to 1 file?",
				confirmLabel: "Discard",
			};
		}
		case "selected": {
			const unit = totalCount === 1 ? "file" : "files";
			return {
				title: `Discard ${totalCount} unstaged ${unit}?`,
				confirmLabel:
					totalCount === 1 ? "Discard" : `Discard ${totalCount} files`,
			};
		}
		case "all": {
			return {
				title:
					totalCount === 1
						? "Discard unstaged changes to 1 file?"
						: `Discard all ${totalCount} unstaged files?`,
				confirmLabel: "Discard all",
			};
		}
		default: {
			return assertNeverMode(mode);
		}
	}
}

export function summarizePendingDiscard(
	pending: PendingDiscard,
): DiscardConfirmationSummary {
	let trackedCount = 0;
	let untrackedCount = 0;
	for (const target of pending.targets) {
		if (target.kind === "untracked") {
			untrackedCount += 1;
		} else {
			trackedCount += 1;
		}
	}

	const { title, confirmLabel } = resolveTitleAndAction(
		pending.mode,
		pending.targets.length,
	);
	const visibleTargets = pending.targets.slice(0, MAX_LISTED_DISCARD_PATHS);
	const remainingCount = pending.targets.length - visibleTargets.length;

	return {
		title,
		confirmLabel,
		trackedCount,
		untrackedCount,
		untrackedSummary: formatUntrackedDeletionSummary(untrackedCount),
		trackedSummary: formatTrackedRestoreSummary(trackedCount),
		visibleTargets,
		remainingCount,
	};
}

export function renderDiscardConfirmDialog<Msg>(
	h: Html.H<Msg>,
	pending: PendingDiscard,
	busy: boolean,
	handlers: {
		readonly onConfirm: Msg;
		readonly onCancel: Msg;
	},
): View.Content<Msg> {
	const summary = summarizePendingDiscard(pending);

	return h.dialog
		.modal(true)
		.class("branch-dialog", "discard-dialog")
		.attrs({
			"aria-labelledby": "discard-confirm-dialog-title",
			"data-dialog": "discard-unstaged",
		})
		.on("cancel", handlers.onCancel)
		.children(
			h.div.class("branch-dialog-form").children(
				h.div
					.class("branch-dialog-header")
					.children(
						h.h2
							.attrs({ id: "discard-confirm-dialog-title" })
							.class("branch-dialog-title")
							.children(summary.title),
					),
				h.ul.class("discard-dialog-list").children(
					...summary.visibleTargets.map((target) =>
						h.li
							.key(`${target.kind}:${target.pathBytes.join(",")}`)
							.class("discard-dialog-item")
							.children(
								h.code
									.class("discard-dialog-path")
									.attrs({ title: target.path })
									.children(target.path),
								target.kind === "untracked"
									? h.span
											.class("discard-dialog-untracked-badge")
											.children("Untracked")
									: View.text(""),
							),
					),
					summary.remainingCount > 0
						? h.li
								.key("remaining")
								.class("discard-dialog-more")
								.children(
									`and ${summary.remainingCount} more ${summary.remainingCount === 1 ? "file" : "files"}`,
								)
						: View.text(""),
				),
				summary.untrackedCount > 0
					? h.div
							.class("branch-dialog-warning")
							.attrs({ role: "alert" })
							.children(
								h.strong.children("Untracked files will be deleted"),
								h.p.children(summary.untrackedSummary),
							)
					: h.p.class("branch-dialog-copy").children(summary.untrackedSummary),
				summary.trackedSummary !== null
					? h.p
							.class("branch-dialog-copy-muted")
							.children(summary.trackedSummary)
					: View.text(""),
				pending.hasConflictedExcluded
					? h.p
							.class("branch-dialog-copy-muted")
							.children("Conflicted files are left untouched.")
					: View.text(""),
				h.p
					.class("discard-dialog-irreversible")
					.children("This cannot be undone."),
				h.div
					.class("branch-dialog-actions")
					.children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", handlers.onCancel)
							.children("Cancel"),
						h.button
							.attr("type", "button")
							.class(
								"shell-button",
								"shell-button-danger",
								"shell-button-danger-solid",
							)
							.disabled(busy)
							.on("click", handlers.onConfirm)
							.children(summary.confirmLabel),
					),
			),
		);
}
