import { View } from "effect/ui";
import { Html } from "effect/ui/html";
import { renderReviewButton } from "../commit-detail";
import {
	type OperationGate,
	renderCloseIcon,
	renderCommandErrorNotice,
} from "../components";
import type { WorkingCopyEntry, WorkingCopyStatus } from "../ipc/bindings";
import { CommitForm } from "./commit-form";
import { renderDiscardConfirmDialog } from "./discard-dialog";
import { renderWorkingCopyDiffSection } from "./working-copy-diff-view";
import { renderWorkingCopyEntryRow } from "./working-copy-entry-row";
import {
	isConflictedEntry,
	isDiscardableUnstagedEntry,
	partitionWorkingCopyEntries,
	workingCopyEntryKey,
} from "./working-copy-node";
import {
	type FileRange,
	visibleFileRange,
	type WorkingCopyPanelModel,
	type WorkingCopySectionId,
	WorkingCopyPanelMessage,
} from "./working-copy-panel-model";

import type { buildWorkingCopySyncMount } from "./working-copy-panel-transitions";

export const revealedUnstagedEntryRef = Html.ref(
	"RevealedUnstagedEntry",
	"button",
);
export const revealedStagedEntryRef = Html.ref("RevealedStagedEntry", "button");

function formatFileCountSummary(count: number): string {
	return count === 1 ? "1 changed file" : `${count} changed files`;
}

function renderPanelHeader(
	h: Html.H<WorkingCopyPanelMessage>,
	changedFileCount: number,
	gate: OperationGate,
	busy: boolean,
) {
	const stashDisabled = busy || changedFileCount <= 0;
	const stashTitle = gate.busy
		? `Unavailable while ${gate.operation ?? "a git operation"} is running`
		: "Stash all uncommitted changes (including untracked files)";

	return h.div.class("working-copy-header").children(
		h.div
			.class("working-copy-header-title")
			.children(
				h.span.class("working-copy-kicker").children("Working copy"),
				h.span
					.class("working-copy-count")
					.children(formatFileCountSummary(changedFileCount)),
			),
		h.div.class("working-copy-header-actions").children(
			h.button
				.attr("type", "button")
				.class(
					"shell-button",
					"shell-button-secondary",
					"working-copy-stash-button",
				)
				.disabled(stashDisabled)
				.attrs({
					"data-working-copy-action": "stash",
					title: stashTitle,
				})
				.on("click", WorkingCopyPanelMessage.ClickedStash())
				.children("Stash"),
			h.button
				.attr("type", "button")
				.class("working-copy-close")
				.attrs({
					"aria-label": "Close working copy",
					title: "Close detail",
				})
				.on("click", WorkingCopyPanelMessage.ClickedClose())
				.children(renderCloseIcon(h, 14)),
		),
	);
}

function renderUnstagedDiscardActions(
	h: Html.H<WorkingCopyPanelMessage>,
	discardableCount: number,
	selectedDiscardableCount: number,
	busy: boolean,
) {
	if (discardableCount === 0) {
		return View.text("");
	}
	return h.div
		.class("working-copy-section-actions")
		.children(
			selectedDiscardableCount > 0
				? h.button
						.attr("type", "button")
						.class(
							"shell-button",
							"shell-button-danger",
							"working-copy-section-action",
						)
						.disabled(busy)
						.on("click", WorkingCopyPanelMessage.RequestedDiscardSelected())
						.children(`Discard selected (${selectedDiscardableCount})`)
				: View.text(""),
			h.button
				.attr("type", "button")
				.class(
					"shell-button",
					"shell-button-danger",
					"working-copy-section-action",
				)
				.disabled(busy)
				.on("click", WorkingCopyPanelMessage.RequestedDiscardAll())
				.children("Discard all"),
		);
}

function renderChangeSection(
	h: Html.H<WorkingCopyPanelMessage>,
	options: {
		readonly title: string;
		readonly sectionId: WorkingCopySectionId;
		readonly emptyMessage: string;
		readonly entries: ReadonlyArray<WorkingCopyEntry>;
		readonly range: FileRange;
		readonly selectedKey: string | null;
		readonly focusIndex: number | null;
		readonly focusRef: ReturnType<typeof Html.ref<"button">>;
		readonly selectedForDiscard: ReadonlySet<string>;
		readonly discardableCount: number;
		readonly selectedDiscardableCount: number;
		readonly gate: OperationGate;
		readonly busy: boolean;
	},
) {
	const { start, end } = visibleFileRange(
		options.range,
		options.entries,
		options.selectedKey,
	);
	const visibleEntries = options.entries.slice(start, end);
	const remainingCount = options.entries.length - end;
	const pageButton = (previous: boolean) =>
		h.button
			.attr("type", "button")
			.class("shell-button", "shell-button-secondary", "working-copy-show-more")
			.on(
				"click",
				WorkingCopyPanelMessage.ClickedShowMore({
					section: options.sectionId,
					range: { start, end },
					previous,
				}),
			)
			.children(
				previous
					? `Show previous (${start} hidden)`
					: `Show more (${remainingCount} remaining)`,
			);

	return h.section
		.class("working-copy-section")
		.attrs({
			"aria-label": options.title,
			"data-section": options.sectionId,
		})
		.children(
			h.div
				.class("working-copy-section-header")
				.children(
					h.div
						.class("working-copy-section-heading")
						.children(
							h.span
								.class("working-copy-section-title")
								.children(options.title),
							h.span
								.class("working-copy-section-count")
								.children(String(options.entries.length)),
						),
					options.sectionId === "unstaged"
						? renderUnstagedDiscardActions(
								h,
								options.discardableCount,
								options.selectedDiscardableCount,
								options.busy,
							)
						: View.text(""),
				),
			start > 0 ? pageButton(true) : View.text(""),
			options.entries.length === 0
				? h.p.class("working-copy-files-empty").children(options.emptyMessage)
				: h.ul
						.class("working-copy-files-list")
						.children(
							visibleEntries.map((entry, idx) =>
								renderWorkingCopyEntryRow(
									h,
									entry,
									options.selectedKey,
									options.focusIndex === start + idx ? options.focusRef : null,
									options.selectedForDiscard,
									options.gate,
									options.busy,
								),
							),
						),
			remainingCount > 0 ? pageButton(false) : View.text(""),
		);
}

export function renderWorkingCopyPanel(
	h: Html.H<WorkingCopyPanelMessage>,
	repositoryId: string,
	headCommitHash: string | null,
	status: WorkingCopyStatus,
	selectedEntryKey: string | null,
	model: WorkingCopyPanelModel,
	gate: OperationGate,
	busy: boolean,
	syncMount: ReturnType<typeof buildWorkingCopySyncMount>,
	open: boolean,
) {
	const { unstaged, staged } = partitionWorkingCopyEntries(status.entries);
	const activeKey = open
		? (model.review.window.activeKey ?? selectedEntryKey)
		: null;
	const entries = [...unstaged, ...staged];
	const first = entries.find((entry) => !isConflictedEntry(entry));
	const selectedForDiscard = new Set(model.selectedForDiscardKeys);
	let discardableCount = 0;
	let selectedDiscardableCount = 0;
	for (const entry of unstaged) {
		if (!isDiscardableUnstagedEntry(entry)) {
			continue;
		}
		discardableCount += 1;
		if (selectedForDiscard.has(workingCopyEntryKey(entry))) {
			selectedDiscardableCount += 1;
		}
	}

	const panel = h.aside
		.class("working-copy-panel")
		.attrs({
			"aria-label": "Working copy changes",
			"data-panel": "working-copy",
			"data-operation": status.operation,
		})
		.onMount(syncMount)
		.children(
			renderPanelHeader(h, status.changedFileCount, gate, busy),
			!open && first !== undefined
				? h.div.class("working-copy-review-action").children(
						renderReviewButton(
							h,
							WorkingCopyPanelMessage.ClickedEntry({
								entryKey: workingCopyEntryKey(first),
							}),
						),
					)
				: View.text(""),
			model.discardError !== null
				? h.div.class("working-copy-discard-error").children(
						renderCommandErrorNotice(h, {
							action: "Discard unstaged changes",
							error: model.discardError,
							onDismiss: WorkingCopyPanelMessage.DismissedDiscardError(),
						}),
					)
				: View.text(""),
			model.mutationError !== null
				? h.div.class("working-copy-mutation-error").children(
						renderCommandErrorNotice(h, {
							action: model.mutationError.action,
							error: model.mutationError.error,
							onDismiss: WorkingCopyPanelMessage.DismissedMutationError(),
						}),
					)
				: View.text(""),
			h.div.class("working-copy-body").children(
				h.div.class("working-copy-lists-pane").children(
					renderChangeSection(h, {
						title: "Unstaged files",
						sectionId: "unstaged",
						emptyMessage: "No unstaged changes.",
						entries: unstaged,
						range: model.unstagedRange,
						selectedKey: activeKey,
						focusIndex:
							model.focusSection === "unstaged" ? model.focusIndex : null,
						focusRef: revealedUnstagedEntryRef,
						selectedForDiscard,
						discardableCount,
						selectedDiscardableCount,
						gate,
						busy,
					}),
					renderChangeSection(h, {
						title: "Staged files",
						sectionId: "staged",
						emptyMessage: "No staged changes.",
						entries: staged,
						range: model.stagedRange,
						selectedKey: activeKey,
						focusIndex:
							model.focusSection === "staged" ? model.focusIndex : null,
						focusRef: revealedStagedEntryRef,
						selectedForDiscard,
						discardableCount: 0,
						selectedDiscardableCount: 0,
						gate,
						busy,
					}),
				),
			),
			CommitForm(h, {
				key: `${repositoryId}:commit-form`,
				props: {
					repositoryId,
					headCommitHash,
					stagedCount: staged.length,
					operation: status.operation,
				},
				onEmit: {
					Committed: ({ hash, amended }) =>
						WorkingCopyPanelMessage.CommittedChanges({ hash, amended }),
					RequestedReload: () => WorkingCopyPanelMessage.RequestedReload(),
				},
			}),
			model.pendingDiscard !== null
				? renderDiscardConfirmDialog(h, model.pendingDiscard, busy, {
						onConfirm: WorkingCopyPanelMessage.ConfirmedDiscard(),
						onCancel: WorkingCopyPanelMessage.CancelledDiscard(),
					})
				: View.text(""),
		);

	return h.div
		.class("detail-workspace")
		.children(
			panel,
			open
				? renderWorkingCopyDiffSection(h, entries, model, gate, busy)
				: View.text(""),
		);
}
