import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import type { ConflictSegment } from "../ipc/bindings";

export const BlockChoice = Schema.Literals(["current", "incoming", "both"]);
export type BlockChoice = typeof BlockChoice.Type;

export const BlockResolutionState = UiSchema.TaggedEnum({
	Unresolved: {},
	Chosen: { choice: BlockChoice, text: Schema.String },
	Edited: { text: Schema.String },
});
export type BlockResolutionState = typeof BlockResolutionState.Type;

export const TextConflictDraftSchema = Schema.Struct({
	blocks: Schema.Record(Schema.String, BlockResolutionState),
	contextEdits: Schema.Record(Schema.String, Schema.String),
	conflictCount: Schema.Finite,
	highlightedUnresolvedBlock: Schema.NullOr(Schema.Finite),
	unresolvedNotice: Schema.NullOr(Schema.String),
});
export type TextConflictDraft = typeof TextConflictDraftSchema.Type;

export const CachedConflictDraftSchema = Schema.Struct({
	version: Schema.String,
	draft: TextConflictDraftSchema,
});
export type CachedConflictDraft = typeof CachedConflictDraftSchema.Type;

function assertNeverChoice(value: never): never {
	throw new Error(`Unexpected block choice: ${JSON.stringify(value)}`);
}

function blockKey(blockIndex: number): string {
	return String(blockIndex);
}

export function segmentKey(segmentIndex: number): string {
	return String(segmentIndex);
}

function normalizeNewlines(text: string): string {
	return text.replaceAll("\r\n", "\n");
}

export function splitEditedTextLines(text: string): Array<string> {
	if (text.length === 0) {
		return [];
	}
	return normalizeNewlines(text).split("\n");
}

export function linesForBlockChoice(
	segment: ConflictSegment,
	choice: BlockChoice,
): ReadonlyArray<string> {
	switch (choice) {
		case "current": {
			return segment.currentLines;
		}
		case "incoming": {
			return segment.incomingLines;
		}
		case "both": {
			return [...segment.currentLines, ...segment.incomingLines];
		}
		default: {
			return assertNeverChoice(choice);
		}
	}
}

export function createInitialTextDraft(
	conflictCount: number,
): TextConflictDraft {
	const blocks: Record<string, BlockResolutionState> = {};
	for (let idx = 0; idx < conflictCount; idx += 1) {
		blocks[blockKey(idx)] = BlockResolutionState.Unresolved();
	}
	return {
		blocks,
		contextEdits: {},
		conflictCount,
		highlightedUnresolvedBlock: null,
		unresolvedNotice: null,
	};
}

export function getBlockResolutionState(
	draft: TextConflictDraft,
	blockIndex: number,
): BlockResolutionState {
	return (
		draft.blocks[blockKey(blockIndex)] ?? BlockResolutionState.Unresolved()
	);
}

export function getBlockResultText(
	draft: TextConflictDraft,
	blockIndex: number,
): string {
	return BlockResolutionState.match(
		getBlockResolutionState(draft, blockIndex),
		{
			Unresolved: () => "",
			Chosen: ({ text }) => text,
			Edited: ({ text }) => text,
		},
	);
}

export function getContextResultText(
	draft: TextConflictDraft,
	segmentIndex: number,
	segment: ConflictSegment,
): string {
	return (
		draft.contextEdits[segmentKey(segmentIndex)] ??
		segment.resultLines.join("\n")
	);
}

function isBlockResolved(state: BlockResolutionState): boolean {
	return BlockResolutionState.match(state, {
		Unresolved: () => false,
		Chosen: () => true,
		Edited: () => true,
	});
}

export function findFirstUnresolvedBlock(
	draft: TextConflictDraft,
): number | null {
	for (let idx = 0; idx < draft.conflictCount; idx += 1) {
		if (!isBlockResolved(getBlockResolutionState(draft, idx))) {
			return idx;
		}
	}
	return null;
}

export function countResolvedBlocks(draft: TextConflictDraft): number {
	let resolved = 0;
	for (let idx = 0; idx < draft.conflictCount; idx += 1) {
		if (isBlockResolved(getBlockResolutionState(draft, idx))) {
			resolved += 1;
		}
	}
	return resolved;
}

export function chooseBlockResolution(
	draft: TextConflictDraft,
	segments: ReadonlyArray<ConflictSegment>,
	blockIndex: number,
	choice: BlockChoice,
): TextConflictDraft {
	const segment = segments.find(
		(candidate) =>
			candidate.kind === "conflict" && candidate.blockIndex === blockIndex,
	);
	if (segment === undefined) {
		return draft;
	}
	const text = linesForBlockChoice(segment, choice).join("\n");
	const nextBlocks = {
		...draft.blocks,
		[blockKey(blockIndex)]: BlockResolutionState.Chosen({ choice, text }),
	};
	const clearHighlight = draft.highlightedUnresolvedBlock === blockIndex;
	return {
		...draft,
		blocks: nextBlocks,
		highlightedUnresolvedBlock: clearHighlight
			? null
			: draft.highlightedUnresolvedBlock,
		unresolvedNotice: clearHighlight ? null : draft.unresolvedNotice,
	};
}

export function editBlockResultText(
	draft: TextConflictDraft,
	blockIndex: number,
	text: string,
): TextConflictDraft {
	const current = getBlockResolutionState(draft, blockIndex);
	const normalized = normalizeNewlines(text);
	const nextState =
		!isBlockResolved(current) && normalized.length === 0
			? BlockResolutionState.Unresolved()
			: BlockResolutionState.Edited({ text: normalized });
	const clearHighlight =
		isBlockResolved(nextState) &&
		draft.highlightedUnresolvedBlock === blockIndex;
	return {
		...draft,
		blocks: {
			...draft.blocks,
			[blockKey(blockIndex)]: nextState,
		},
		highlightedUnresolvedBlock: clearHighlight
			? null
			: draft.highlightedUnresolvedBlock,
		unresolvedNotice: clearHighlight ? null : draft.unresolvedNotice,
	};
}

export function resetBlockResolution(
	draft: TextConflictDraft,
	blockIndex: number,
): TextConflictDraft {
	return {
		...draft,
		blocks: {
			...draft.blocks,
			[blockKey(blockIndex)]: BlockResolutionState.Unresolved(),
		},
	};
}

export function editContextSegmentText(
	draft: TextConflictDraft,
	segmentIndex: number,
	text: string,
): TextConflictDraft {
	return {
		...draft,
		contextEdits: {
			...draft.contextEdits,
			[segmentKey(segmentIndex)]: normalizeNewlines(text),
		},
	};
}
