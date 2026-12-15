import { describe, expect, it } from "vitest";
import {
	finishReviewRequest,
	requestDiff,
	initialReview,
	measureReview,
	nextReviewFile,
	type ReviewWindow,
} from "./diff-review";
import { hasStableJumpRange } from "./review-viewport";

function windowAt(key: string): ReviewWindow {
	return {
		height: 360,
		activeKey: key,
		files: [{ key, top: 0, height: 960056 }],
	};
}

describe("Continuous review", () => {
	it("skips animation when a pending file can shift a nearby jump", () => {
		const pending = [{ offsetTop: 260, offsetHeight: 100 }];
		expect(hasStableJumpRange(100, 460, 360, pending)).toBe(false);
		expect(hasStableJumpRange(460, 100, 360, pending)).toBe(false);
		expect(hasStableJumpRange(500, 780, 360, pending)).toBe(false);
		expect(hasStableJumpRange(1000, 1300, 360, pending)).toBe(true);
		expect(hasStableJumpRange(100, 460, 360, [])).toBe(true);
	});

	it("bounds payloads and reserved space across 38 files of 48,000 rows", () => {
		let review = initialReview();
		let files: Record<string, { version: number }> = {};
		for (let i = 0; i < 38; i++) {
			const key = String(i);
			const next = measureReview(review, files, windowAt(key));
			review = next.review;
			expect(nextReviewFile(review, next.files, 0)).toBe(key);
			files = { ...next.files, [key]: { version: 0 } };
			expect(Object.keys(files)).toEqual([key]);
		}
		expect(Object.keys(review.heights)).toHaveLength(37);
		expect(
			Object.values(review.heights).reduce(
				(total, height) => total + height,
				0,
			),
		).toBeLessThan(32_000_000);
		expect(review.revision).toBeGreaterThan(0);
	});

	it("prioritizes the active file only after the pending file leaves the window", () => {
		const window = windowAt("visible");
		const pending = { ...initialReview(), loadingKey: "first", window };
		expect(nextReviewFile(pending, {}, 0)).toBe("visible");
		const nearby = {
			...pending,
			window: {
				...window,
				files: [{ key: "first", top: 50 }, ...window.files],
			},
		};
		expect(nextReviewFile(nearby, {}, 0)).toBeNull();
		expect(nextReviewFile(pending, {}, 0, new Set(["visible"]))).toBeNull();
	});

	it("bounds automatic reads during fast scroll and discards the superseded result", () => {
		const first = requestDiff(initialReview(), "first");
		const second = requestDiff(first, "second");
		const scrolled = { ...second, window: windowAt("third") };
		expect(nextReviewFile(scrolled, {}, 0)).toBeNull();
		const completed = finishReviewRequest(scrolled, first.generation);
		expect(completed.key).toBeNull();
		expect(completed.review.loadingKey).toBe("second");
		expect(completed.review.revision).toBeGreaterThan(scrolled.revision);
		expect(nextReviewFile(completed.review, {}, 0)).toBe("third");
	});

	it("retains a replacement spacer when the reader moves on before the diff arrives", () => {
		const pending = {
			...initialReview(),
			loadingKey: "replacement",
			window: windowAt("replacement"),
		};
		const next = measureReview(pending, {}, windowAt("later"));
		expect(next.review.heights["replacement"]).toBe(960056);
		expect(next.files).toEqual({});
	});

	it("retains a line selection on just one side of the same path", () => {
		const selected = "unstaged:97";
		const other = "staged:97";
		const data = { version: 1 };
		const measured = measureReview(
			initialReview(),
			{ [selected]: data, [other]: data },
			windowAt("unstaged:98"),
			selected,
		);
		expect(measured.files).toEqual({ [selected]: data });
	});
});
