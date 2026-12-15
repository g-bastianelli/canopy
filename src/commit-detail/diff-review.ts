import { Schema } from "effect";
import type { FileDiff } from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import {
	DEFAULT_DIFF_VIEWPORT_HEIGHT,
	DiffRowSchema,
	computeDiffGutterWidth,
	flattenDiffRows,
} from "./diff-view";

export const ReviewWindow = Schema.Struct({
	height: Schema.Finite,
	activeKey: Schema.NullOr(Schema.String),
	files: Schema.Array(
		Schema.Struct({
			key: Schema.String,
			anchor: Schema.optionalKey(Schema.String),
			top: Schema.Finite,
			height: Schema.optionalKey(Schema.Finite),
		}),
	),
});
export type ReviewWindow = typeof ReviewWindow.Type;

export const Review = Schema.Struct({
	generation: Schema.Finite,
	loadingKey: Schema.NullOr(Schema.String),
	supersededGeneration: Schema.NullOr(Schema.Finite),
	target: Schema.NullOr(Schema.String),
	jump: Schema.Finite,
	revision: Schema.Finite,
	collapsed: Schema.Array(Schema.String),
	heights: Schema.Record(Schema.String, Schema.Finite),
	window: ReviewWindow,
});
export type Review = typeof Review.Type;

export function reviewFiles<S extends Schema.Top>(schema: S) {
	return Schema.Record(
		Schema.String,
		Schema.Union([
			Schema.Struct({ error: CommandErrorSchema, version: Schema.Finite }),
			Schema.Struct({
				diff: schema,
				rows: Schema.Array(DiffRowSchema),
				gutterWidth: Schema.String,
				version: Schema.NullOr(Schema.Finite),
			}),
		]),
	);
}

export function prepareReviewFile<
	D extends FileDiff | { readonly diff: FileDiff },
>(diff: D, version: number | null) {
	const rows = flattenDiffRows("diff" in diff ? diff.diff : diff);
	return { diff, rows, gutterWidth: computeDiffGutterWidth(rows), version };
}

export function initialReview(generation = 0): Review {
	return {
		generation,
		loadingKey: null,
		supersededGeneration: null,
		target: null,
		jump: 0,
		revision: 0,
		collapsed: [],
		heights: {},
		window: {
			height: DEFAULT_DIFF_VIEWPORT_HEIGHT,
			activeKey: null,
			files: [],
		},
	};
}

export function jumpToFile(review: Review, key: string): Review {
	return {
		...review,
		target: key,
		jump: review.jump + 1,
		collapsed: review.collapsed.filter((item) => item !== key),
		window: {
			...review.window,
			activeKey: key,
			files: [
				{ key, top: 0 },
				...review.window.files.filter((file) => file.key !== key),
			],
		},
	};
}

export function toggleReviewFile(review: Review, key: string): Review {
	const collapsed = review.collapsed.includes(key)
		? review.collapsed.filter((item) => item !== key)
		: [...review.collapsed, key];
	return { ...review, collapsed, revision: review.revision + 1 };
}

export function requestDiff(review: Review, key: string): Review {
	return {
		...review,
		loadingKey: key,
		generation: review.generation + 1,
		supersededGeneration:
			review.loadingKey === null
				? review.supersededGeneration
				: review.generation,
	};
}

// A response that arrives after its placeholder left the window must not resize it.
export function finishReviewRequest(
	review: Review,
	generation: number,
	key = review.loadingKey,
) {
	if (generation === review.supersededGeneration) {
		// Free the second slot and measure again in case the reader has moved on.
		return {
			review: {
				...review,
				supersededGeneration: null,
				revision: review.revision + 1,
			},
			key: null,
		};
	}
	if (
		generation !== review.generation ||
		key === null ||
		key !== review.loadingKey
	)
		return { review, key: null };
	return {
		review: { ...review, loadingKey: null, revision: review.revision + 1 },
		key: review.window.files.some((file) => file.key === key) ? key : null,
	};
}

// Keep measured space for evicted files so the scrollbar and anchor stay stable.
export function measureReview<T>(
	review: Review,
	files: Readonly<Record<string, T>>,
	window: ReviewWindow,
	pinnedKey: string | null = null,
) {
	const visible = new Set(window.files.map(({ key }) => key));
	const retained = Object.fromEntries(
		Object.entries(files).filter(
			([key]) => visible.has(key) || key === pinnedKey,
		),
	);
	let updated: Record<string, number> | undefined;
	for (const { key, height } of review.window.files) {
		if (
			height !== undefined &&
			!visible.has(key) &&
			review.heights[key] !== height
		) {
			updated ??= { ...review.heights };
			updated[key] = height;
		}
	}
	// Leave room for full-size visible files below the browser scroll-height limit.
	let revision = review.revision;
	if (updated) {
		const budget = 16_000_000;
		const total = Object.values(updated).reduce(
			(sum, height) => sum + height,
			0,
		);
		if (total > budget) {
			const limit = Math.floor(budget / Object.keys(updated).length);
			for (const [key, height] of Object.entries(updated)) {
				updated[key] = Math.min(height, limit);
			}
			revision++;
		}
	}
	return {
		review: { ...review, window, revision, heights: updated ?? review.heights },
		files: retained,
	};
}

// Serialize nearby reads. Only the active file can supersede an offscreen read.
export function nextReviewFile(
	review: Review,
	files: Readonly<Record<string, { readonly version: number | null }>>,
	version: number,
	skip?: ReadonlySet<string>,
) {
	const needsDiff = (key: string) =>
		!skip?.has(key) &&
		(files[key] === undefined ||
			(files[key].version !== version && !review.collapsed.includes(key)));
	const active = review.window.activeKey;
	if (review.loadingKey !== null) {
		if (review.supersededGeneration !== null) return null;
		const nearby = review.window.files.some(
			({ key }) => key === review.loadingKey,
		);
		return !nearby && active !== null && needsDiff(active) ? active : null;
	}
	if (active !== null && needsDiff(active)) return active;
	return review.window.files.find(({ key }) => needsDiff(key))?.key ?? null;
}
