import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import type {
	CommandError,
	GraphCommit,
	GraphSnapshot,
	HeadState,
	HistoryPage,
} from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import {
	buildWorktreeLabelsByCommit,
	WorktreeActivation,
	type WorktreeLabel,
} from "../worktrees";
import { GraphSnapshotSchema, HistoryPageSchema } from "./graph-ipc-schemas";
import { DEFAULT_VIEWPORT_HEIGHT, shouldLoadNextPage } from "./graph-viewport";
import {
	appendGraphLayoutPage,
	computeGraphLayout,
	type GraphLayoutRow,
} from "./lane-layout";
import { buildRefLabelsByCommit, type GraphRefLabel } from "./ref-labels";

export interface GraphData {
	readonly commits: ReadonlyArray<GraphCommit>;
	readonly commitHashes: ReadonlySet<string>;
	readonly rows: ReadonlyArray<GraphLayoutRow<GraphCommit>>;
	readonly endLanes: ReadonlyArray<string | null>;
	readonly maxLanes: number;
	readonly refLabelsByCommit: ReadonlyMap<string, ReadonlyArray<GraphRefLabel>>;
	readonly worktreeLabelsByCommit: ReadonlyMap<
		string,
		ReadonlyArray<WorktreeLabel>
	>;
	readonly head: HeadState;
	readonly hasMore: boolean;
	readonly nextOffset: number | null;
	readonly pageSize: number;
}

function isGraphData(value: unknown): value is GraphData {
	return (
		typeof value === "object" &&
		value !== null &&
		"commits" in value &&
		"rows" in value &&
		"refLabelsByCommit" in value &&
		"worktreeLabelsByCommit" in value &&
		"head" in value
	);
}

const GraphDataSchema = Schema.declare<GraphData>(isGraphData);

const GraphPhase = Schema.Literals(["loading", "ready", "error"]);

export const RowNavDirection = Schema.Literals([
	"prev",
	"next",
	"first",
	"last",
]);
export type RowNavDirection = typeof RowNavDirection.Type;

export const GraphViewModel = Schema.Struct({
	phase: GraphPhase,
	data: Schema.NullOr(GraphDataSchema),
	snapshotError: Schema.NullOr(CommandErrorSchema),
	nextPageError: Schema.NullOr(CommandErrorSchema),
	blockedNextPageOffset: Schema.NullOr(Schema.Finite),
	loadingNextPage: Schema.Boolean,
	selectedRowId: Schema.NullOr(Schema.String),
	openOverflowRowId: Schema.NullOr(Schema.String),
	scrollTop: Schema.Finite,
	keyboardScrollRevision: Schema.Finite,
	viewportHeight: Schema.Finite,
	requestGeneration: Schema.Finite,
	nextPageGeneration: Schema.Finite,
});
export type GraphViewModel = typeof GraphViewModel.Type;

export const GraphViewMessage = UiSchema.TaggedEnum({
	RequestedReload: {},
	SucceededLoadSnapshot: {
		snapshot: GraphSnapshotSchema,
		generation: Schema.Finite,
	},
	FailedLoadSnapshot: {
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	Scrolled: { top: Schema.Finite },
	ResizedViewport: { height: Schema.Finite },
	ClickedRow: { rowId: Schema.String },
	ClickedWorktree: { worktree: WorktreeActivation },
	ToggledOverflow: { rowId: Schema.String },
	ClosedOverflow: {},
	PressedRowNav: { direction: RowNavDirection },
	SucceededLoadNextPage: {
		page: HistoryPageSchema,
		generation: Schema.Finite,
	},
	FailedLoadNextPage: {
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	RetriedNextPage: {},
	DismissedNextPageError: {},
});
export type GraphViewMessage = typeof GraphViewMessage.Type;

export function createInitialGraphModel(): GraphViewModel {
	return {
		phase: "loading",
		data: null,
		snapshotError: null,
		nextPageError: null,
		blockedNextPageOffset: null,
		loadingNextPage: false,
		selectedRowId: null,
		openOverflowRowId: null,
		scrollTop: 0,
		keyboardScrollRevision: 0,
		viewportHeight: DEFAULT_VIEWPORT_HEIGHT,
		requestGeneration: 1,
		nextPageGeneration: 0,
	};
}

export function applySnapshotLoaded(
	model: GraphViewModel,
	snapshot: GraphSnapshot,
): GraphViewModel {
	const layout = computeGraphLayout(snapshot.history.commits);
	const commitHashes = new Set(snapshot.history.commits.map((c) => c.hash));
	const refLabelsByCommit = buildRefLabelsByCommit(snapshot.refs);
	const worktreeLabelsByCommit = buildWorktreeLabelsByCommit(
		snapshot.worktrees,
		snapshot.refs,
	);
	const selectionStillExists =
		model.selectedRowId !== null &&
		layout.rows.some((row) => row.id === model.selectedRowId);

	return {
		...model,
		phase: "ready",
		data: {
			commits: snapshot.history.commits,
			commitHashes,
			rows: layout.rows,
			endLanes: layout.endLanes,
			maxLanes: layout.maxLanes,
			refLabelsByCommit,
			worktreeLabelsByCommit,
			head: snapshot.refs.head,
			hasMore: snapshot.history.hasMore,
			nextOffset: snapshot.history.nextOffset,
			pageSize: snapshot.history.pageSize,
		},
		snapshotError: null,
		nextPageError: null,
		blockedNextPageOffset: null,
		loadingNextPage: false,
		selectedRowId: selectionStillExists ? model.selectedRowId : null,
		openOverflowRowId:
			model.openOverflowRowId !== null &&
			layout.rows.some((row) => row.id === model.openOverflowRowId)
				? model.openOverflowRowId
				: null,
	};
}

export function applyNextPageLoaded(
	data: GraphData,
	page: HistoryPage,
): GraphData {
	const freshCommits = page.commits.filter(
		(commit) => !data.commitHashes.has(commit.hash),
	);
	const combinedCommits =
		freshCommits.length === 0
			? data.commits
			: [...data.commits, ...freshCommits];
	const commitHashes = new Set(data.commitHashes);
	for (const commit of freshCommits) {
		commitHashes.add(commit.hash);
	}
	const layout =
		freshCommits.length === 0
			? {
					rows: data.rows,
					endLanes: data.endLanes,
					maxLanes: data.maxLanes,
				}
			: appendGraphLayoutPage(
					{
						rows: data.rows,
						endLanes: data.endLanes,
						maxLanes: data.maxLanes,
					},
					freshCommits,
				);

	return {
		...data,
		commits: combinedCommits,
		commitHashes,
		rows: layout.rows,
		endLanes: layout.endLanes,
		maxLanes: layout.maxLanes,
		hasMore: page.hasMore,
		nextOffset: page.nextOffset,
		pageSize: page.pageSize,
	};
}

export function needsNextPage(model: GraphViewModel): number | null {
	if (model.phase !== "ready" || model.data === null) {
		return null;
	}
	const nextOffset = model.data.nextOffset;
	if (
		nextOffset === null ||
		!shouldLoadNextPage({
			totalRows: model.data.rows.length,
			scrollTop: model.scrollTop,
			viewportHeight: model.viewportHeight,
			hasMore: model.data.hasMore,
			nextOffset,
			loadingNextPage: model.loadingNextPage,
			hasNextPageError:
				model.nextPageError !== null ||
				model.blockedNextPageOffset === nextOffset,
		})
	) {
		return null;
	}
	return nextOffset;
}

const STICKY_HEADER_HEIGHT = 26;
const ROW_HEIGHT_PX = 30;

export function resolveRowNavSelection(
	rows: ReadonlyArray<GraphLayoutRow<GraphCommit>>,
	selectedRowId: string | null,
	direction: RowNavDirection,
	scrollTop: number,
	viewportHeight: number,
): { readonly rowId: string; readonly scrollTop: number } | null {
	const targetId = resolveRowNavTarget(rows, selectedRowId, direction);
	if (targetId === null) {
		return null;
	}
	const targetIndex = rows.findIndex((row) => row.id === targetId);
	if (targetIndex === -1) {
		return null;
	}
	const rowTop = targetIndex * ROW_HEIGHT_PX;
	const rowBottom = rowTop + ROW_HEIGHT_PX;
	const visibleContentHeight = Math.max(
		ROW_HEIGHT_PX,
		viewportHeight - STICKY_HEADER_HEIGHT,
	);
	let nextScrollTop = scrollTop;
	if (rowTop < scrollTop) {
		nextScrollTop = rowTop;
	} else if (rowBottom > scrollTop + visibleContentHeight) {
		nextScrollTop = rowBottom - visibleContentHeight;
	}
	return {
		rowId: targetId,
		scrollTop: Math.max(0, nextScrollTop),
	};
}

function assertNeverDirection(value: never): never {
	throw new Error(
		`Unexpected row navigation direction: ${JSON.stringify(value)}`,
	);
}

function resolveRowNavTarget(
	rows: ReadonlyArray<GraphLayoutRow<GraphCommit>>,
	selectedRowId: string | null,
	direction: RowNavDirection,
): string | null {
	const firstRow = rows[0];
	const lastRow = rows.at(-1);
	if (firstRow === undefined || lastRow === undefined) {
		return null;
	}
	const currentIndex =
		selectedRowId === null
			? -1
			: rows.findIndex((row) => row.id === selectedRowId);

	switch (direction) {
		case "first": {
			return firstRow.id;
		}
		case "last": {
			return lastRow.id;
		}
		case "prev": {
			const target = currentIndex <= 0 ? firstRow : rows[currentIndex - 1];
			return target !== undefined ? target.id : firstRow.id;
		}
		case "next": {
			if (currentIndex === -1) {
				return firstRow.id;
			}
			const nextRow = rows[Math.min(rows.length - 1, currentIndex + 1)];
			return nextRow !== undefined ? nextRow.id : lastRow.id;
		}
		default: {
			return assertNeverDirection(direction);
		}
	}
}

export function applySnapshotFailure(
	model: GraphViewModel,
	error: CommandError,
	generation: number,
): GraphViewModel {
	if (generation !== model.requestGeneration) {
		return model;
	}
	return {
		...model,
		phase: "error",
		snapshotError: error,
		loadingNextPage: false,
	};
}
