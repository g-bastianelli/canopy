import { View } from "effect/ui";
import { Html } from "effect/ui/html";
import type { ConflictSegment } from "../ipc/bindings";
import {
	BlockResolutionState,
	type TextConflictDraft,
	getBlockResolutionState,
	getBlockResultText,
} from "./conflict-resolution-state";
import { ConflictViewMessage } from "./conflict-view-model";

export function conflictBlockTextareaRef(blockIndex: number) {
	return Html.ref(`ConflictBlock:${blockIndex}`, "textarea");
}

export function countTextareaRows(text: string): number {
	if (text.length === 0) {
		return 2;
	}
	return Math.max(2, Math.min(24, text.split("\n").length));
}

export function renderSideLines<Msg>(
	h: Html.H<Msg>,
	lines: ReadonlyArray<string>,
	startLine: number,
	paneClass: string,
) {
	if (lines.length === 0) {
		return h.div
			.class("conflict-pane-cell", paneClass, "conflict-pane-empty")
			.children(h.span.class("conflict-empty-marker").children("(empty)"));
	}
	return h.div.class("conflict-pane-cell", paneClass).children(
		lines.map((lineText, idx) =>
			h.div
				.key(`${startLine}:${idx}`)
				.class("conflict-code-line")
				.children(
					h.span
						.class("conflict-line-num")
						.attrs({ "aria-hidden": "true" })
						.children(String(startLine + idx)),
					h.span.class("conflict-line-text").children(lineText),
				),
		),
	);
}

function describeBlockStatus(state: BlockResolutionState): {
	readonly label: string;
	readonly badgeClass: string;
	readonly activeChoice: "current" | "incoming" | "both" | null;
	readonly canReset: boolean;
} {
	return BlockResolutionState.match(state, {
		Unresolved: () => ({
			label: "Unresolved",
			badgeClass: "conflict-status-unresolved",
			activeChoice: null,
			canReset: false,
		}),
		Chosen: ({ choice }) => ({
			label:
				choice === "current"
					? "Current"
					: choice === "incoming"
						? "Incoming"
						: "Both",
			badgeClass: "conflict-status-resolved",
			activeChoice: choice,
			canReset: true,
		}),
		Edited: () => ({
			label: "Edited",
			badgeClass: "conflict-status-resolved",
			activeChoice: null,
			canReset: true,
		}),
	});
}

function renderBlockChoiceButton(
	h: Html.H<ConflictViewMessage>,
	label: string,
	active: boolean,
	busy: boolean,
	blockIndex: number,
	choice: "current" | "incoming" | "both",
) {
	return h.button
		.attr("type", "button")
		.class(
			"shell-button",
			...(active ? ["shell-button-primary"] : ["shell-button-secondary"]),
			"conflict-block-action",
		)
		.disabled(busy)
		.attrs({ "aria-pressed": `${active}` })
		.on("click", () =>
			ConflictViewMessage.ChoseBlockResolution({ blockIndex, choice }),
		)
		.children(label);
}

export function renderConflictBlockSegment(
	h: Html.H<ConflictViewMessage>,
	segment: ConflictSegment,
	segmentIndex: number,
	blockIndex: number,
	conflictCount: number,
	draft: TextConflictDraft,
	busy: boolean,
) {
	const status = describeBlockStatus(
		getBlockResolutionState(draft, blockIndex),
	);
	const resultText = getBlockResultText(draft, blockIndex);
	const isHighlighted = draft.highlightedUnresolvedBlock === blockIndex;

	return h.section
		.key(`block:${blockIndex}:${segmentIndex}`)
		.class(
			"conflict-segment",
			"conflict-block",
			...(isHighlighted ? ["conflict-block-highlighted"] : []),
		)
		.attrs({
			"data-conflict-block": String(blockIndex),
			"data-highlighted-unresolved": isHighlighted ? "true" : "false",
			"aria-label": `Conflict ${blockIndex + 1} of ${conflictCount}`,
		})
		.children(
			h.div.class("conflict-block-header").children(
				h.div
					.class("conflict-block-title-group")
					.children(
						h.span
							.class("conflict-block-title")
							.children(`Conflict ${blockIndex + 1} of ${conflictCount}`),
						h.span
							.class("conflict-block-badge", status.badgeClass)
							.children(status.label),
					),
				h.div.class("conflict-block-actions").children(
					renderBlockChoiceButton(
						h,
						"Use current",
						status.activeChoice === "current",
						busy,
						blockIndex,
						"current",
					),
					renderBlockChoiceButton(
						h,
						"Use incoming",
						status.activeChoice === "incoming",
						busy,
						blockIndex,
						"incoming",
					),
					renderBlockChoiceButton(
						h,
						"Use both",
						status.activeChoice === "both",
						busy,
						blockIndex,
						"both",
					),
					status.canReset
						? h.button
								.attr("type", "button")
								.class(
									"shell-button",
									"shell-button-ghost",
									"conflict-block-action",
								)
								.disabled(busy)
								.on("click", () =>
									ConflictViewMessage.ResetBlockResolution({ blockIndex }),
								)
								.children("Reset")
						: View.text(""),
				),
			),
			h.div.class("conflict-three-col-row").children(
				renderSideLines(
					h,
					segment.currentLines,
					segment.currentStartLine,
					"conflict-pane-current",
				),
				h.div.class("conflict-pane-cell", "conflict-pane-result").children(
					h.textarea
						.ref(conflictBlockTextareaRef(blockIndex))
						.class("conflict-result-textarea")
						.attrs({
							rows: String(countTextareaRows(resultText)),
							spellcheck: "false",
							placeholder:
								"Choose a side above or type resolution for this block\u2026",
							"aria-label": `Result for conflict ${blockIndex + 1} of ${conflictCount}`,
						})
						.disabled(busy)
						.value(resultText)
						.on("input", ({ value }) =>
							ConflictViewMessage.EditedBlockResult({
								blockIndex,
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
