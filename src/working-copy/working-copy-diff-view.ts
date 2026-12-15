import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { renderDiffReview, renderDiffView } from "../commit-detail";
import type { OperationGate } from "../components";
import {
	isConflictedEntry,
	workingCopyAnchor,
	workingCopyEntryKey,
} from "./working-copy-node";
import type { WorkingCopyEntry, WorkingCopyFileDiff } from "../ipc/bindings";
import {
	WorkingCopyPanelMessage,
	type WorkingCopyPanelModel,
} from "./working-copy-panel-model";

function busyTitle(gate: OperationGate): string | undefined {
	if (!gate.busy) {
		return undefined;
	}
	return gate.operation !== null && gate.operation.trim().length > 0
		? `Waiting for ${gate.operation}`
		: "Waiting for running git operation";
}

function formatLineActionLabel(
	side: WorkingCopyEntry["side"],
	selectedCount: number,
): string {
	const verb = side === "unstaged" ? "Stage lines" : "Unstage lines";
	return selectedCount > 0 ? `${verb} (${selectedCount})` : verb;
}

function formatLineStagingNotice(diff: WorkingCopyFileDiff): string | null {
	if (diff.isConflicted) {
		return "Conflicted file \u2014 resolve conflicts before staging individual lines.";
	}
	if (diff.diff.isBinary) {
		return "Binary file \u2014 diff not shown. Only whole-file staging is available.";
	}
	if (diff.isUntracked) {
		return "Untracked file \u2014 only whole-file staging is available.";
	}
	if (diff.diff.isTruncated) {
		return "Large diff truncated \u2014 only whole-file staging is available.";
	}
	return null;
}

function renderDiffActionBar(
	h: Html.H<WorkingCopyPanelMessage>,
	entry: WorkingCopyEntry,
	fileDiff: WorkingCopyFileDiff,
	selectedCount: number,
	gate: OperationGate,
	busy: boolean,
	linesDisabled: boolean,
) {
	const disabledTitle = busyTitle(gate);
	const isUnstaged = entry.side === "unstaged";
	return h.div.class("working-copy-diff-bar").children(
		h.span
			.class("working-copy-side")
			.children(isUnstaged ? "Unstaged" : "Staged"),
		selectedCount > 0
			? h.span
					.class("working-copy-diff-summary")
					.children(
						`${selectedCount} ${selectedCount === 1 ? "line" : "lines"} selected`,
					)
			: View.text(""),
		h.div.class("working-copy-diff-actions").children(
			fileDiff.canStageLines && selectedCount > 0
				? h.button
						.attr("type", "button")
						.class("shell-button", "shell-button-ghost")
						.disabled(linesDisabled)
						.attrs(disabledTitle ? { title: disabledTitle } : {})
						.on("click", WorkingCopyPanelMessage.ClearedLineSelection())
						.children("Clear")
				: View.text(""),
			fileDiff.canStageLines && selectedCount > 0
				? h.button
						.attr("type", "button")
						.class("shell-button", "shell-button-primary")
						.disabled(linesDisabled)
						.attrs({
							"data-action": isUnstaged ? "stage-lines" : "unstage-lines",
							...(disabledTitle ? { title: disabledTitle } : {}),
						})
						.on(
							"click",
							isUnstaged
								? WorkingCopyPanelMessage.ClickedStageLines()
								: WorkingCopyPanelMessage.ClickedUnstageLines(),
						)
						.children(formatLineActionLabel(entry.side, selectedCount))
				: View.text(""),
			h.button
				.attr("type", "button")
				.class("shell-button", "shell-button-secondary")
				.disabled(busy)
				.attrs({
					"data-action": isUnstaged ? "stage-diff-file" : "unstage-diff-file",
					...(disabledTitle ? { title: disabledTitle } : {}),
				})
				.on(
					"click",
					WorkingCopyPanelMessage.ClickedFileAction({
						entryKey: workingCopyEntryKey(entry),
					}),
				)
				.children(isUnstaged ? "Stage file" : "Unstage file"),
		),
	);
}

export function renderWorkingCopyDiffSection(
	h: Html.H<WorkingCopyPanelMessage>,
	entries: ReadonlyArray<WorkingCopyEntry>,
	model: WorkingCopyPanelModel,
	gate: OperationGate,
	busy: boolean,
) {
	return renderDiffReview(h, {
		review: model.review,
		title: "Working copy · Select changed lines to stage or unstage",
		files: entries,
		keyOf: workingCopyEntryKey,
		anchorOf: workingCopyAnchor,
		results: model.files,
		renderNotice: (entry) =>
			isConflictedEntry(entry)
				? h.div.class("diff-viewer-header").children(
						h.span
							.class("diff-viewer-path")
							.attrs({ title: entry.path })
							.children(entry.path),
						h.span.class("working-copy-conflicted-chip").children("Conflicted"),
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-secondary")
							.attrs({ "aria-label": `Resolve ${entry.path}` })
							.on(
								"click",
								WorkingCopyPanelMessage.ClickedEntry({
									entryKey: workingCopyEntryKey(entry),
								}),
							)
							.children("Resolve conflicts"),
					)
				: undefined,
		onClose: WorkingCopyPanelMessage.ClickedCloseReview(),
		onRetry: (entry) =>
			WorkingCopyPanelMessage.RequestedRetryFileDiff({
				entryKey: workingCopyEntryKey(entry),
			}),
		onMeasure: (window) => WorkingCopyPanelMessage.MeasuredReview({ window }),
		render: (entry, result, top, collapsed) => {
			const entryKey = workingCopyEntryKey(entry);
			const workingCopyDiff = result.diff;
			const keys =
				model.lineEntryKey === entryKey ? model.selectedLineKeys : [];
			const disabled = busy || result.version !== model.lastSeenStatusRevision;
			const noticeText = formatLineStagingNotice(workingCopyDiff);
			const noticeBanner =
				noticeText !== null && !workingCopyDiff.diff.isBinary
					? h.div
							.class("working-copy-diff-notice")
							.attrs({ role: "status" })
							.children(noticeText)
					: View.text("");
			return renderDiffView(h, {
				diff: workingCopyDiff.diff,
				rows: result.rows,
				gutterWidth: result.gutterWidth,
				scrollTop: top,
				viewportHeight: model.review.window.height,
				headerActions: renderDiffActionBar(
					h,
					entry,
					workingCopyDiff,
					keys.length,
					gate,
					busy,
					disabled,
				),
				collapsed,
				onToggle: WorkingCopyPanelMessage.ToggledFile({ key: entryKey }),
				noticeBanner,
				...(workingCopyDiff.diff.isBinary && noticeText !== null
					? { emptyNoticeOverride: noticeText }
					: {}),
				...(workingCopyDiff.canStageLines
					? {
							selection: {
								enabled: true,
								selectedKeys: new Set(keys),
								disabled,
								onToggleLine: (hunkIndex, lineIndex, shiftKey) =>
									WorkingCopyPanelMessage.ToggledDiffLine({
										entryKey,
										hunkIndex,
										lineIndex,
										shiftKey,
									}),
							},
						}
					: {}),
			});
		},
	});
}
