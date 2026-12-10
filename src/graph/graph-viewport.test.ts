import { describe, expect, it } from "vitest";
import { GRAPH_ROW_HEIGHT } from "./graph-svg";
import { computeVisibleRange, shouldLoadNextPage } from "./graph-viewport";

describe("computeVisibleRange", () => {
	it("returns an empty range when there are no rows", () => {
		expect(computeVisibleRange(0, 0, 720)).toEqual({
			startIndex: 0,
			endIndex: 0,
			totalHeight: 0,
		});
	});

	it("renders only rows in view plus overscan clamped to loaded rows", () => {
		const totalRows = 5000;
		const atTop = computeVisibleRange(totalRows, 0, 300, 4);
		expect(atTop).toEqual({
			startIndex: 0,
			endIndex: 14,
			totalHeight: 5000 * GRAPH_ROW_HEIGHT,
		});

		const scrolled = computeVisibleRange(totalRows, 3000, 300, 4);
		expect(scrolled).toEqual({
			startIndex: 96,
			endIndex: 114,
			totalHeight: 5000 * GRAPH_ROW_HEIGHT,
		});

		const atBottom = computeVisibleRange(totalRows, 5000 * 30 - 300, 300, 4);
		expect(atBottom).toEqual({
			startIndex: 4986,
			endIndex: 5000,
			totalHeight: 5000 * GRAPH_ROW_HEIGHT,
		});
	});
});

describe("shouldLoadNextPage", () => {
	it("triggers only when the last loaded row enters one screen below the viewport (AC-011)", () => {
		// 100 rows = 3000px total height; viewport = 600px.
		// Threshold: 3000 - (scrollTop + 600) <= 600  <=>  scrollTop >= 1800.
		expect(
			shouldLoadNextPage({
				totalRows: 100,
				scrollTop: 1799,
				viewportHeight: 600,
				hasMore: true,
				nextOffset: 100,
				loadingNextPage: false,
				hasNextPageError: false,
			}),
		).toBe(false);

		expect(
			shouldLoadNextPage({
				totalRows: 100,
				scrollTop: 1800,
				viewportHeight: 600,
				hasMore: true,
				nextOffset: 100,
				loadingNextPage: false,
				hasNextPageError: false,
			}),
		).toBe(true);
	});

	it("does not trigger when loading, errored, or no more pages exist", () => {
		const base = {
			totalRows: 40,
			scrollTop: 600,
			viewportHeight: 600,
			hasMore: true,
			nextOffset: 40,
			loadingNextPage: false,
			hasNextPageError: false,
		};

		expect(shouldLoadNextPage({ ...base, hasMore: false })).toBe(false);
		expect(shouldLoadNextPage({ ...base, nextOffset: null })).toBe(false);
		expect(shouldLoadNextPage({ ...base, loadingNextPage: true })).toBe(false);
		expect(shouldLoadNextPage({ ...base, hasNextPageError: true })).toBe(false);
	});
});
