import { describe, expect, it } from "vitest";
import type { FileDiff } from "../ipc/bindings";
import {
	computeDiffGutterWidth,
	computeDiffVisibleRange,
	DIFF_ROW_HEIGHT,
	describeFileStatus,
	diffLineKey,
	flattenDiffRows,
	formatDiffTitle,
} from "./diff-view";

describe("diff-view helpers", () => {
	it("maps file change statuses to dual-signal codes and labels", () => {
		expect(describeFileStatus("added")).toMatchObject({
			code: "A",
			label: "Added",
		});
		expect(describeFileStatus("modified")).toMatchObject({
			code: "M",
			label: "Modified",
		});
		expect(describeFileStatus("deleted")).toMatchObject({
			code: "D",
			label: "Deleted",
		});
		expect(describeFileStatus("renamed")).toMatchObject({
			code: "R",
			label: "Renamed",
		});
		expect(formatDiffTitle("src/new.ts", "src/old.ts")).toBe(
			"src/old.ts \u2192 src/new.ts",
		);
		expect(formatDiffTitle("src/same.ts", null)).toBe("src/same.ts");
	});

	it("flattens hunks into rows with preserved line numbers and skips binary diffs", () => {
		const textDiff: FileDiff = {
			path: "src/app.ts",
			oldPath: null,
			status: "modified",
			isBinary: false,
			additions: 1,
			deletions: 1,
			oldMode: "100644",
			newMode: "100644",
			isTruncated: false,
			hunks: [
				{
					header: "@@ -10,3 +10,3 @@",
					oldStart: 10,
					oldCount: 3,
					newStart: 10,
					newCount: 3,
					lines: [
						{ kind: "context", oldLine: 10, newLine: 10, text: "const a = 1;" },
						{ kind: "deletion", oldLine: 11, newLine: null, text: "old();" },
						{ kind: "addition", oldLine: null, newLine: 11, text: "next();" },
					],
				},
			],
		};
		const rows = flattenDiffRows(textDiff);
		expect(rows).toHaveLength(4);
		expect(rows[0]).toEqual({
			kind: "hunkHeader",
			key: "h:0",
			hunkIndex: 0,
			header: "@@ -10,3 +10,3 @@",
		});
		expect(rows[2]).toMatchObject({
			kind: "line",
			hunkIndex: 0,
			lineIndex: 1,
			line: { kind: "deletion", oldLine: 11, newLine: null, text: "old();" },
		});

		const binaryDiff: FileDiff = {
			...textDiff,
			path: "logo.png",
			isBinary: true,
			additions: null,
			deletions: null,
		};
		expect(flattenDiffRows(binaryDiff)).toEqual([]);
	});

	it("computes bounded visible row windows for large virtualized diffs", () => {
		const range = computeDiffVisibleRange(2000, 400, 200);
		expect(range.totalHeight).toBe(2000 * DIFF_ROW_HEIGHT);
		// 400 / 20 = row 20, 200 / 20 = 10 rows, +/- 12 overscan -> [8, 42)
		expect(range.startIndex).toBe(8);
		expect(range.endIndex).toBe(42);
		expect(computeDiffVisibleRange(0, 0, 200)).toEqual({
			startIndex: 0,
			endIndex: 0,
			totalHeight: 0,
		});
	});

	it("sizes diff gutters in character units for 5-digit line numbers", () => {
		const smallRows = flattenDiffRows({
			path: "src/small.ts",
			oldPath: null,
			status: "modified",
			isBinary: false,
			additions: 1,
			deletions: 0,
			oldMode: null,
			newMode: null,
			isTruncated: false,
			hunks: [
				{
					header: "@@ -1,1 +1,2 @@",
					oldStart: 1,
					oldCount: 1,
					newStart: 1,
					newCount: 2,
					lines: [
						{ kind: "context", oldLine: 1, newLine: 1, text: "a" },
						{ kind: "addition", oldLine: null, newLine: 2, text: "b" },
					],
				},
			],
		});
		const largeRows = flattenDiffRows({
			path: "src/large.ts",
			oldPath: null,
			status: "modified",
			isBinary: false,
			additions: 1,
			deletions: 0,
			oldMode: null,
			newMode: null,
			isTruncated: false,
			hunks: [
				{
					header: "@@ -10499,1 +10499,2 @@",
					oldStart: 10_499,
					oldCount: 1,
					newStart: 10_499,
					newCount: 2,
					lines: [
						{ kind: "context", oldLine: 10_499, newLine: 10_499, text: "a" },
						{ kind: "addition", oldLine: null, newLine: 10_500, text: "b" },
					],
				},
			],
		});

		expect(computeDiffGutterWidth(smallRows)).toBe("34px");
		expect(computeDiffGutterWidth(largeRows)).toBe("6.5ch");
		expect(diffLineKey(2, 7)).toBe("2:7");
	});
});
