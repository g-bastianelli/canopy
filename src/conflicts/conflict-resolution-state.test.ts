import { describe, expect, it } from "vitest";
import type { ConflictSegment } from "../ipc/bindings";
import {
	chooseBlockResolution,
	countResolvedBlocks,
	createInitialTextDraft,
	editBlockResultText,
	editContextSegmentText,
	findFirstUnresolvedBlock,
	getBlockResultText,
	resetBlockResolution,
} from "./conflict-resolution-state";
import { assembleResolvedText } from "./conflict-text-assembly";

const sampleSegments: ReadonlyArray<ConflictSegment> = [
	{
		kind: "unchanged",
		blockIndex: null,
		currentStartLine: 1,
		currentLines: ["const a = 1;"],
		currentLineEndings: ["\n"],
		incomingStartLine: 1,
		incomingLines: ["const a = 1;"],
		incomingLineEndings: ["\n"],
		resultLines: ["const a = 1;"],
		resultLineEndings: ["\n"],
	},
	{
		kind: "conflict",
		blockIndex: 0,
		currentStartLine: 2,
		currentLines: ["const b = 'current';"],
		currentLineEndings: ["\n"],
		incomingStartLine: 2,
		incomingLines: ["const b = 'incoming';"],
		incomingLineEndings: ["\n"],
		resultLines: [],
		resultLineEndings: [],
	},
	{
		kind: "autoMergedIncoming",
		blockIndex: null,
		currentStartLine: 3,
		currentLines: ["const c = 0;"],
		currentLineEndings: ["\n"],
		incomingStartLine: 3,
		incomingLines: ["const c = 2;"],
		incomingLineEndings: ["\n"],
		resultLines: ["const c = 2;"],
		resultLineEndings: ["\n"],
	},
	{
		kind: "conflict",
		blockIndex: 1,
		currentStartLine: 4,
		currentLines: ["const d = 'cur-d';"],
		currentLineEndings: ["\n"],
		incomingStartLine: 4,
		incomingLines: [],
		incomingLineEndings: [],
		resultLines: [],
		resultLineEndings: [],
	},
];

describe("conflict-resolution-state", () => {
	it("tracks unresolved blocks and points to the first unresolved block (AC-068)", () => {
		let draft = createInitialTextDraft(2);
		expect(findFirstUnresolvedBlock(draft)).toBe(0);
		expect(countResolvedBlocks(draft)).toBe(0);

		expect(assembleResolvedText(sampleSegments, draft, "lf")).toEqual({
			ok: false,
			firstUnresolvedBlock: 0,
		});

		// Resolve block 1 only -> first unresolved must still be 0.
		draft = chooseBlockResolution(draft, sampleSegments, 1, "current");
		expect(findFirstUnresolvedBlock(draft)).toBe(0);
		expect(countResolvedBlocks(draft)).toBe(1);
		expect(assembleResolvedText(sampleSegments, draft, "lf")).toEqual({
			ok: false,
			firstUnresolvedBlock: 0,
		});

		// Resolve block 0, reset block 1 -> first unresolved advances to 1.
		draft = chooseBlockResolution(draft, sampleSegments, 0, "incoming");
		draft = resetBlockResolution(draft, 1);
		expect(findFirstUnresolvedBlock(draft)).toBe(1);
		expect(assembleResolvedText(sampleSegments, draft, "lf")).toEqual({
			ok: false,
			firstUnresolvedBlock: 1,
		});
	});

	it("writes current, incoming, or both into the result and keeps result editable (AC-066, AC-067)", () => {
		let draft = createInitialTextDraft(2);
		draft = chooseBlockResolution(draft, sampleSegments, 0, "both");
		expect(getBlockResultText(draft, 0)).toBe(
			"const b = 'current';\nconst b = 'incoming';",
		);

		// Choosing incoming on block 1 (where incoming is empty `[]`) resolves it cleanly as deletion of that block.
		draft = chooseBlockResolution(draft, sampleSegments, 1, "incoming");
		expect(countResolvedBlocks(draft)).toBe(2);
		expect(findFirstUnresolvedBlock(draft)).toBeNull();

		expect(assembleResolvedText(sampleSegments, draft, "lf")).toEqual({
			ok: true,
			content:
				"const a = 1;\nconst b = 'current';\nconst b = 'incoming';\nconst c = 2;\n",
		});

		// Further editing inside block 0 and context segment updates the assembled result.
		draft = editBlockResultText(draft, 0, "const b = 'merged';");
		draft = editContextSegmentText(draft, 0, "const a = 10;");
		expect(assembleResolvedText(sampleSegments, draft, "crlf")).toEqual({
			ok: true,
			content: "const a = 10;\r\nconst b = 'merged';\r\nconst c = 2;\n",
		});
	});

	it("marks a block resolved when edited directly and keeps empty non-edited text unresolved", () => {
		let draft = createInitialTextDraft(2);
		draft = editBlockResultText(draft, 0, "");
		expect(findFirstUnresolvedBlock(draft)).toBe(0);

		draft = editBlockResultText(draft, 0, "custom line");
		expect(findFirstUnresolvedBlock(draft)).toBe(1);

		// Clearing a previously chosen block to empty text stays Edited (intentional empty resolution).
		draft = chooseBlockResolution(draft, sampleSegments, 1, "current");
		draft = editBlockResultText(draft, 1, "");
		expect(findFirstUnresolvedBlock(draft)).toBeNull();
		expect(assembleResolvedText(sampleSegments, draft, "lf")).toEqual({
			ok: true,
			content: "const a = 1;\ncustom line\nconst c = 2;\n",
		});
	});

	it("preserves per-line terminators and chosen EOF newline without stack overflow on huge files", () => {
		const mixedSegments: ReadonlyArray<ConflictSegment> = [
			{
				kind: "unchanged",
				blockIndex: null,
				currentStartLine: 1,
				currentLines: ["first", "second"],
				currentLineEndings: ["\r\n", "\n"],
				incomingStartLine: 1,
				incomingLines: ["first", "second"],
				incomingLineEndings: ["\r\n", "\n"],
				resultLines: ["first", "second"],
				resultLineEndings: ["\r\n", "\n"],
			},
			{
				kind: "conflict",
				blockIndex: 0,
				currentStartLine: 3,
				currentLines: ["old"],
				currentLineEndings: ["\n"],
				incomingStartLine: 3,
				incomingLines: ["new"],
				incomingLineEndings: [""],
				resultLines: [],
				resultLineEndings: [],
			},
		];

		let draft = createInitialTextDraft(1);
		draft = chooseBlockResolution(draft, mixedSegments, 0, "incoming");
		expect(assembleResolvedText(mixedSegments, draft, "lf")).toEqual({
			ok: true,
			content: "first\r\nsecond\nnew",
		});

		const lineCount = 200_000;
		const largeLines = Array.from({ length: lineCount }, () => "line");
		const largeEndings = Array.from({ length: lineCount }, () => "\n");
		const largeSegments: ReadonlyArray<ConflictSegment> = [
			{
				kind: "unchanged",
				blockIndex: null,
				currentStartLine: 1,
				currentLines: largeLines,
				currentLineEndings: largeEndings,
				incomingStartLine: 1,
				incomingLines: largeLines,
				incomingLineEndings: largeEndings,
				resultLines: largeLines,
				resultLineEndings: largeEndings,
			},
		];
		const outcome = assembleResolvedText(
			largeSegments,
			createInitialTextDraft(0),
			"lf",
		);
		expect(outcome.ok ? outcome.content.length : -1).toBe(lineCount * 5);
	});
});
