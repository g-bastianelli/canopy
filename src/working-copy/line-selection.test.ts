import { describe, expect, it } from "vitest";
import type { DiffRow } from "../commit-detail";
import {
	selectedKeysToDiffLineRefs,
	toggleDiffLineSelection,
} from "./line-selection";

const sampleRows: ReadonlyArray<DiffRow> = [
	{ kind: "hunkHeader", key: "h:0", hunkIndex: 0, header: "@@ -1,3 +1,4 @@" },
	{
		kind: "line",
		key: "l:0:0",
		hunkIndex: 0,
		lineIndex: 0,
		line: { kind: "context", oldLine: 1, newLine: 1, text: "ctx" },
	},
	{
		kind: "line",
		key: "l:0:1",
		hunkIndex: 0,
		lineIndex: 1,
		line: { kind: "deletion", oldLine: 2, newLine: null, text: "old" },
	},
	{
		kind: "line",
		key: "l:0:2",
		hunkIndex: 0,
		lineIndex: 2,
		line: { kind: "addition", oldLine: null, newLine: 2, text: "new1" },
	},
	{
		kind: "line",
		key: "l:0:3",
		hunkIndex: 0,
		lineIndex: 3,
		line: { kind: "addition", oldLine: null, newLine: 3, text: "new2" },
	},
	{
		kind: "line",
		key: "l:0:4",
		hunkIndex: 0,
		lineIndex: 4,
		line: {
			kind: "noNewline",
			oldLine: null,
			newLine: null,
			text: "\\ No newline at end of file",
		},
	},
];

describe("line-selection helpers", () => {
	it("toggles selectable lines, ignores context/noNewline, and supports shift ranges", () => {
		const ignored = toggleDiffLineSelection([], null, sampleRows, 0, 0, false);
		expect(ignored).toEqual({ selectedKeys: [], anchorKey: null });

		const first = toggleDiffLineSelection([], null, sampleRows, 0, 1, false);
		expect(first).toEqual({ selectedKeys: ["0:1"], anchorKey: "0:1" });

		// Shift+click on 0:3 selects the range 0:1..0:3 and preserves anchor 0:1.
		const ranged = toggleDiffLineSelection(
			first.selectedKeys,
			first.anchorKey,
			sampleRows,
			0,
			3,
			true,
		);
		expect(ranged).toEqual({
			selectedKeys: ["0:1", "0:2", "0:3"],
			anchorKey: "0:1",
		});

		// Normal click toggles 0:2 off while keeping ordered keys.
		const toggledOff = toggleDiffLineSelection(
			ranged.selectedKeys,
			ranged.anchorKey,
			sampleRows,
			0,
			2,
			false,
		);
		expect(toggledOff).toEqual({
			selectedKeys: ["0:1", "0:3"],
			anchorKey: "0:2",
		});

		expect(
			selectedKeysToDiffLineRefs(toggledOff.selectedKeys, sampleRows),
		).toEqual([
			{ hunkIndex: 0, lineIndex: 1 },
			{ hunkIndex: 0, lineIndex: 3 },
		]);
	});
});
