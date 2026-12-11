import { type Mount, View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { renderDiffView } from "../commit-detail";
import {
	type OperationGate,
	renderCommandErrorNotice,
	renderLoadingSkeleton,
} from "../components";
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

function unstageOldPathBytes(
	entry: WorkingCopyEntry,
): ReadonlyArray<number> | null {
	return entry.changeType === "renamed" ? entry.oldPathBytes : null;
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
) {
	const disabledTitle = busyTitle(gate);
	const isUnstaged = entry.side === "unstaged";
	const oldPathBytes = unstageOldPathBytes(entry);
	const wholeActionMsg = isUnstaged
		? WorkingCopyPanelMessage.ClickedStageFile({
				pathBytes: entry.pathBytes,
				oldPathBytes,
			})
		: WorkingCopyPanelMessage.ClickedUnstageFile({
				pathBytes: entry.pathBytes,
				oldPathBytes,
			});

	return h.div.class("working-copy-diff-bar").children(
		h.span
			.class("working-copy-diff-summary")
			.children(
				fileDiff.canStageLines
					? selectedCount > 0
						? `${selectedCount} ${selectedCount === 1 ? "line" : "lines"} selected`
						: "Click changed lines to select"
					: "Whole-file staging only",
			),
		h.div.class("working-copy-diff-actions").children(
			fileDiff.canStageLines && selectedCount > 0
				? h.button
						.attr("type", "button")
						.class("shell-button", "shell-button-ghost")
						.disabled(busy)
						.attrs(disabledTitle ? { title: disabledTitle } : {})
						.on("click", WorkingCopyPanelMessage.ClearedLineSelection())
						.children("Clear")
				: View.text(""),
			fileDiff.canStageLines
				? h.button
						.attr("type", "button")
						.class("shell-button", "shell-button-primary")
						.disabled(busy || selectedCount === 0)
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
				.on("click", wholeActionMsg)
				.children(isUnstaged ? "Stage file" : "Unstage file"),
		),
	);
}

function assertNeverDiffPhase(value: never): never {
	throw new Error(`Unexpected diff phase: ${JSON.stringify(value)}`);
}

export function renderWorkingCopyDiffSection(
	h: Html.H<WorkingCopyPanelMessage>,
	selectedEntry: WorkingCopyEntry | null,
	model: WorkingCopyPanelModel,
	gate: OperationGate,
	busy: boolean,
	diffMount: Mount.Issued<WorkingCopyPanelMessage, never, HTMLElement, number>,
): View.Content<WorkingCopyPanelMessage> {
	if (selectedEntry === null) {
		return h.div
			.class("working-copy-diff-placeholder")
			.children("Select a file to inspect its diff or stage individual lines.");
	}

	switch (model.diffPhase) {
		case "idle":
		case "loading": {
			return renderLoadingSkeleton(h, {
				className: "commit-diff-loading",
				statusText: `Loading diff for ${selectedEntry.path}\u2026`,
				barWidths: [78, 62, 84, 56],
			});
		}
		case "error": {
			if (model.diffError === null) {
				return View.text("");
			}
			return h.div.class("commit-diff-error").children(
				renderCommandErrorNotice(h, {
					action: "Load working-copy diff",
					error: model.diffError,
					retry: {
						label: "Retry",
						onRetry: WorkingCopyPanelMessage.RequestedRetryFileDiff(),
					},
				}),
			);
		}
		case "ready": {
			if (model.diff === null) {
				return View.text("");
			}
			const workingCopyDiff = model.diff;
			const noticeText = formatLineStagingNotice(workingCopyDiff);
			const selectedCount = workingCopyDiff.canStageLines
				? model.selectedLineKeys.length
				: 0;
			const noticeBanner =
				noticeText !== null && !workingCopyDiff.diff.isBinary
					? h.div
							.class("working-copy-diff-notice")
							.attrs({ role: "status" })
							.children(noticeText)
					: View.text("");

			return h.div.class("working-copy-diff-pane").children(
				renderDiffActionBar(
					h,
					selectedEntry,
					workingCopyDiff,
					selectedCount,
					gate,
					busy,
				),
				renderDiffView(h, {
					diff: workingCopyDiff.diff,
					rows: model.diffRows,
					scrollTop: model.diffScrollTop,
					viewportHeight: model.diffViewportHeight,
					onScroll: (top) => WorkingCopyPanelMessage.ScrolledDiff({ top }),
					viewportMount: diffMount,
					noticeBanner,
					...(workingCopyDiff.diff.isBinary && noticeText !== null
						? { emptyNoticeOverride: noticeText }
						: {}),
					...(workingCopyDiff.canStageLines
						? {
								selection: {
									enabled: true,
									selectedKeys: new Set(model.selectedLineKeys),
									disabled: busy,
									onToggleLine: (hunkIndex, lineIndex, shiftKey) =>
										WorkingCopyPanelMessage.ToggledDiffLine({
											hunkIndex,
											lineIndex,
											shiftKey,
										}),
								},
							}
						: {}),
				}),
			);
		}
		default: {
			return assertNeverDiffPhase(model.diffPhase);
		}
	}
}
