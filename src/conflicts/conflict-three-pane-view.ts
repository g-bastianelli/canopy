import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type {
	ConflictSegment,
	ConflictSegmentKind,
	ConflictSideLabels,
} from "../ipc/bindings";
import {
	countTextareaRows,
	renderConflictBlockSegment,
	renderSideLines,
} from "./conflict-block-segment";
import {
	type TextConflictDraft,
	countResolvedBlocks,
	getContextResultText,
} from "./conflict-resolution-state";
import { ConflictViewMessage } from "./conflict-view-model";

function assertNeverSegmentKind(value: never): never {
	throw new Error(`Unexpected conflict segment kind: ${JSON.stringify(value)}`);
}

function resolveSideLabels(
	labels: ConflictSideLabels,
	overrideIncomingLabel: string | null,
): ConflictSideLabels {
	return {
		currentLabel: labels.currentLabel,
		incomingLabel:
			overrideIncomingLabel !== null && overrideIncomingLabel.length > 0
				? overrideIncomingLabel
				: labels.incomingLabel,
	};
}

function renderAutoMergeHint(kind: ConflictSegmentKind): string | null {
	switch (kind) {
		case "autoMergedCurrent": {
			return "Auto-merged change from current";
		}
		case "autoMergedIncoming": {
			return "Auto-merged change from incoming";
		}
		case "autoMergedBoth": {
			return "Matching change on both sides";
		}
		case "unchanged":
		case "conflict": {
			return null;
		}
		default: {
			return assertNeverSegmentKind(kind);
		}
	}
}

const COLLAPSED_CONTEXT_LINE_THRESHOLD = 20;

function renderNonConflictSegment(
	h: Html.H<ConflictViewMessage>,
	segment: ConflictSegment,
	segmentIndex: number,
	draft: TextConflictDraft,
	expandedContextSegments: Readonly<Record<string, boolean>>,
	busy: boolean,
) {
	const segKey = String(segmentIndex);
	const hasEdit = draft.contextEdits[segKey] !== undefined;
	const isExpanded = expandedContextSegments[segKey] === true;
	const lineCount = segment.resultLines.length;
	if (
		segment.kind === "unchanged" &&
		lineCount > COLLAPSED_CONTEXT_LINE_THRESHOLD &&
		!hasEdit &&
		!isExpanded
	) {
		const startLine = segment.currentStartLine;
		const endLine = startLine + lineCount - 1;
		return h.div
			.key(`seg:${segmentIndex}:collapsed`)
			.class("conflict-segment", "conflict-collapsed-context")
			.attrs({ "data-segment-kind": "unchanged" })
			.children(
				h.span
					.class("conflict-collapsed-label")
					.children(`Lines ${startLine}\u2013${endLine} unchanged`),
				h.button
					.attr("type", "button")
					.class("shell-button", "shell-button-secondary")
					.on("click", () =>
						ConflictViewMessage.ExpandedContextSegment({ segmentIndex }),
					)
					.children(`Show ${lineCount} unchanged lines`),
			);
	}

	const resultText = getContextResultText(draft, segmentIndex, segment);
	const hint = renderAutoMergeHint(segment.kind);
	return h.div
		.key(`seg:${segmentIndex}`)
		.class("conflict-segment", `conflict-segment-${segment.kind}`)
		.attrs({ "data-segment-kind": segment.kind })
		.children(
			hint !== null
				? h.div.class("conflict-automerge-bar").children(hint)
				: View.text(""),
			h.div.class("conflict-three-col-row").children(
				renderSideLines(
					h,
					segment.currentLines,
					segment.currentStartLine,
					"conflict-pane-current",
				),
				h.div.class("conflict-pane-cell", "conflict-pane-result").children(
					h.textarea
						.class("conflict-result-textarea")
						.attrs({
							rows: String(countTextareaRows(resultText)),
							spellcheck: "false",
							"aria-label": `Result text for segment ${segmentIndex + 1}`,
						})
						.disabled(busy)
						.value(resultText)
						.on("input", ({ value }) =>
							ConflictViewMessage.EditedContextSegment({
								segmentIndex,
								text: value,
							}),
						),
				),
				renderSideLines(
					h,
					segment.incomingLines,
					segment.incomingStartLine,
					"conflict-pane-incoming",
				),
			),
		);
}

export function renderThreePaneConflictBody(
	h: Html.H<ConflictViewMessage>,
	options: {
		readonly labels: ConflictSideLabels;
		readonly overrideIncomingLabel: string | null;
		readonly segments: ReadonlyArray<ConflictSegment>;
		readonly conflictCount: number;
		readonly draft: TextConflictDraft;
		readonly expandedContextSegments: Readonly<Record<string, boolean>>;
		readonly busy: boolean;
	},
) {
	const sideLabels = resolveSideLabels(
		options.labels,
		options.overrideIncomingLabel,
	);
	const resolvedCount = countResolvedBlocks(options.draft);

	return h.div.class("conflict-three-pane").children(
		h.div.class("conflict-pane-headers").children(
			h.div
				.class("conflict-pane-header", "conflict-pane-header-current")
				.attrs({ "data-pane": "current" })
				.children(
					h.span.class("conflict-pane-title").children(sideLabels.currentLabel),
				),
			h.div
				.class("conflict-pane-header", "conflict-pane-header-result")
				.attrs({ "data-pane": "result" })
				.children(
					h.span.class("conflict-pane-title").children("Result"),
					h.span
						.class("conflict-progress-pill")
						.children(`${resolvedCount} of ${options.conflictCount} resolved`),
				),
			h.div
				.class("conflict-pane-header", "conflict-pane-header-incoming")
				.attrs({ "data-pane": "incoming" })
				.children(
					h.span
						.class("conflict-pane-title")
						.children(sideLabels.incomingLabel),
				),
		),
		options.draft.unresolvedNotice !== null
			? h.div
					.class("conflict-unresolved-notice")
					.attrs({ role: "alert" })
					.children(options.draft.unresolvedNotice)
			: View.text(""),
		h.div
			.class("conflict-segments-scroll")
			.children(
				options.segments.map((segment, segmentIndex) =>
					segment.kind === "conflict" && segment.blockIndex !== null
						? renderConflictBlockSegment(
								h,
								segment,
								segmentIndex,
								segment.blockIndex,
								options.conflictCount,
								options.draft,
								options.busy,
							)
						: renderNonConflictSegment(
								h,
								segment,
								segmentIndex,
								options.draft,
								options.expandedContextSegments,
								options.busy,
							),
				),
			),
	);
}
