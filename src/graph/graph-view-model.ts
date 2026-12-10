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
import { RowNavDirection } from "./graph-selection";
import {
	computeVisibleRange,
	DEFAULT_VIEWPORT_HEIGHT,
	shouldLoadNextPage,
} from "./graph-viewport";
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

export const GraphViewModel = Schema.Struct({
	phase: GraphPhase,
	data: Schema.NullOr(GraphDataSchema),
	snapshotError: Schema.NullOr(CommandErrorSchema),
	nextPageError: Schema.NullOr(CommandErrorSchema),
	blockedNextPageOffset: Schema.NullOr(Schema.Finite),
	loadingNextPage: Schema.Boolean,
	selectedRowId: Schema.NullOr(Schema.String),
	openOverflowRowId: Schema.NullOr(Schema.String),
	hoverOverflowRowId: Schema.NullOr(Schema.String),
	suppressedHoverOverflowRowId: Schema.NullOr(Schema.String),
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
	ClearedSelection: {},
	SelectedParentCommit: { hash: Schema.String },
	ClickedWorktree: { worktree: WorktreeActivation },
	ToggledOverflow: { rowId: Schema.String },
	EnteredOverflow: { rowId: Schema.String },
	LeftOverflow: { rowId: Schema.String },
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
		hoverOverflowRowId: null,
		suppressedHoverOverflowRowId: null,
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
		hoverOverflowRowId:
			model.hoverOverflowRowId !== null &&
			layout.rows.some((row) => row.id === model.hoverOverflowRowId)
				? model.hoverOverflowRowId
				: null,
		suppressedHoverOverflowRowId: null,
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

export function pruneVisibleOverflow(model: GraphViewModel): GraphViewModel {
	if (
		model.data === null ||
		(model.openOverflowRowId === null &&
			model.hoverOverflowRowId === null &&
			model.suppressedHoverOverflowRowId === null)
	) {
		return model;
	}
	const range = computeVisibleRange(
		model.data.rows.length,
		model.scrollTop,
		model.viewportHeight,
	);
	const visibleRows = model.data.rows.slice(range.startIndex, range.endIndex);
	const hasRow = (rowId: string | null) =>
		rowId !== null && visibleRows.some((row) => row.id === rowId);
	const openOverflowRowId = hasRow(model.openOverflowRowId)
		? model.openOverflowRowId
		: null;
	const hoverOverflowRowId = hasRow(model.hoverOverflowRowId)
		? model.hoverOverflowRowId
		: null;
	const suppressedHoverOverflowRowId = hasRow(
		model.suppressedHoverOverflowRowId,
	)
		? model.suppressedHoverOverflowRowId
		: null;
	if (
		openOverflowRowId === model.openOverflowRowId &&
		hoverOverflowRowId === model.hoverOverflowRowId &&
		suppressedHoverOverflowRowId === model.suppressedHoverOverflowRowId
	) {
		return model;
	}
	return {
		...model,
		openOverflowRowId,
		hoverOverflowRowId,
		suppressedHoverOverflowRowId,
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
