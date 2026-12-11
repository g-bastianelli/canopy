import type { ConflictLineEnding, ConflictSegment } from "../ipc/bindings";
import {
	BlockResolutionState,
	findFirstUnresolvedBlock,
	getBlockResolutionState,
	linesForBlockChoice,
	segmentKey,
	splitEditedTextLines,
	type TextConflictDraft,
} from "./conflict-resolution-state";

export type AssembleResolvedTextOutcome =
	| { readonly ok: true; readonly content: string }
	| { readonly ok: false; readonly firstUnresolvedBlock: number };

function assertNeverLineEnding(value: never): never {
	throw new Error(`Unexpected line ending: ${JSON.stringify(value)}`);
}

interface SegmentChunkList {
	readonly lines: ReadonlyArray<string>;
	readonly endings: ReadonlyArray<string>;
}

function appendLinesWithEndings(
	chunks: Array<string>,
	lines: ReadonlyArray<string>,
	endings: ReadonlyArray<string>,
	defaultSep: string,
	ensureTrailingSep: boolean,
): void {
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		if (line === undefined) {
			continue;
		}
		const isLast = i === lines.length - 1;
		const rawEnding = endings[i] ?? defaultSep;
		const ending =
			isLast && ensureTrailingSep && rawEnding.length === 0
				? defaultSep
				: rawEnding;
		chunks.push(line, ending);
	}
}

function referenceEndingsForSegment(
	segment: ConflictSegment,
	state: BlockResolutionState | null,
): ReadonlyArray<string> {
	if (segment.kind !== "conflict" || state === null) {
		return segment.resultLineEndings;
	}
	return BlockResolutionState.match(state, {
		Unresolved: () => segment.currentLineEndings,
		Chosen: ({ choice }) => {
			if (choice === "incoming") return segment.incomingLineEndings;
			if (choice === "current") return segment.currentLineEndings;
			return segment.incomingLineEndings.length > 0
				? segment.incomingLineEndings
				: segment.currentLineEndings;
		},
		Edited: () =>
			segment.currentLineEndings.length > 0
				? segment.currentLineEndings
				: segment.incomingLineEndings,
	});
}

function appendEditedLines(
	chunks: Array<string>,
	text: string,
	refEndings: ReadonlyArray<string>,
	defaultSep: string,
	isLastNonEmptySegment: boolean,
): void {
	const editedLines = splitEditedTextLines(text);
	if (editedLines.length === 0) {
		return;
	}
	const lastRefEnding = refEndings.at(-1);
	const keepFinalNewline = !isLastNonEmptySegment || lastRefEnding !== "";
	for (let i = 0; i < editedLines.length; i += 1) {
		const line = editedLines[i];
		if (line === undefined) {
			continue;
		}
		const isLast = i === editedLines.length - 1;
		const ending = isLast && !keepFinalNewline ? "" : defaultSep;
		chunks.push(line, ending);
	}
}

type ResolvedChunkSpec =
	| {
			readonly kind: "unchangedChunks";
			readonly lists: ReadonlyArray<SegmentChunkList>;
			readonly splitBetweenLists: boolean;
	  }
	| {
			readonly kind: "editedText";
			readonly text: string;
			readonly refEndings: ReadonlyArray<string>;
	  };

function resolveSegmentChunkSpec(
	segment: ConflictSegment,
	segmentIndex: number,
	draft: TextConflictDraft,
): ResolvedChunkSpec | null {
	if (segment.kind === "conflict") {
		const blockIndex = segment.blockIndex;
		if (blockIndex === null) {
			return null;
		}
		const state = getBlockResolutionState(draft, blockIndex);
		return BlockResolutionState.match(state, {
			Unresolved: () => null,
			Chosen: ({ choice, text }) => {
				const chosenLines = linesForBlockChoice(segment, choice);
				if (chosenLines.join("\n") !== text) {
					return {
						kind: "editedText" as const,
						text,
						refEndings: referenceEndingsForSegment(segment, state),
					};
				}
				if (choice === "current") {
					return {
						kind: "unchangedChunks" as const,
						lists: [
							{
								lines: segment.currentLines,
								endings: segment.currentLineEndings,
							},
						],
						splitBetweenLists: false,
					};
				}
				if (choice === "incoming") {
					return {
						kind: "unchangedChunks" as const,
						lists: [
							{
								lines: segment.incomingLines,
								endings: segment.incomingLineEndings,
							},
						],
						splitBetweenLists: false,
					};
				}
				return {
					kind: "unchangedChunks" as const,
					lists: [
						{
							lines: segment.currentLines,
							endings: segment.currentLineEndings,
						},
						{
							lines: segment.incomingLines,
							endings: segment.incomingLineEndings,
						},
					],
					splitBetweenLists: segment.incomingLines.length > 0,
				};
			},
			Edited: ({ text }) => ({
				kind: "editedText" as const,
				text,
				refEndings: referenceEndingsForSegment(segment, state),
			}),
		});
	}

	const edited = draft.contextEdits[segmentKey(segmentIndex)];
	if (edited !== undefined && edited !== segment.resultLines.join("\n")) {
		return {
			kind: "editedText",
			text: edited,
			refEndings: segment.resultLineEndings,
		};
	}
	return {
		kind: "unchangedChunks",
		lists: [
			{
				lines: segment.resultLines,
				endings: segment.resultLineEndings,
			},
		],
		splitBetweenLists: false,
	};
}

function formatLineSeparator(lineEnding: ConflictLineEnding): string {
	switch (lineEnding) {
		case "lf": {
			return "\n";
		}
		case "crlf": {
			return "\r\n";
		}
		default: {
			return assertNeverLineEnding(lineEnding);
		}
	}
}

export function assembleResolvedText(
	segments: ReadonlyArray<ConflictSegment>,
	draft: TextConflictDraft,
	lineEnding: ConflictLineEnding,
): AssembleResolvedTextOutcome {
	const firstUnresolved = findFirstUnresolvedBlock(draft);
	if (firstUnresolved !== null) {
		return { ok: false, firstUnresolvedBlock: firstUnresolved };
	}

	const sep = formatLineSeparator(lineEnding);
	const resolvedSpecs: Array<ResolvedChunkSpec> = [];

	for (const [segmentIndex, segment] of segments.entries()) {
		const spec = resolveSegmentChunkSpec(segment, segmentIndex, draft);
		if (spec === null) {
			return {
				ok: false,
				firstUnresolvedBlock: segment.blockIndex ?? 0,
			};
		}
		resolvedSpecs.push(spec);
	}

	let lastNonEmptySpecIndex = -1;
	for (let i = resolvedSpecs.length - 1; i >= 0; i -= 1) {
		const spec = resolvedSpecs[i];
		const nonEmpty =
			spec !== undefined &&
			(spec.kind === "editedText"
				? splitEditedTextLines(spec.text).length > 0
				: spec.lists.some((list) => list.lines.length > 0));
		if (nonEmpty) {
			lastNonEmptySpecIndex = i;
			break;
		}
	}

	const chunks: Array<string> = [];
	for (const [index, spec] of resolvedSpecs.entries()) {
		const isLastNonEmpty = index === lastNonEmptySpecIndex;
		if (spec.kind === "editedText") {
			appendEditedLines(
				chunks,
				spec.text,
				spec.refEndings,
				sep,
				isLastNonEmpty,
			);
			continue;
		}
		for (const [listIdx, list] of spec.lists.entries()) {
			const ensureSep =
				listIdx === 0 && spec.splitBetweenLists && spec.lists.length > 1;
			appendLinesWithEndings(chunks, list.lines, list.endings, sep, ensureSep);
		}
	}

	return {
		ok: true,
		content: chunks.join(""),
	};
}
