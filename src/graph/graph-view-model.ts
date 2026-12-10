import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import type { CommandError, GraphSnapshot, HistoryPage } from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import { WorktreeActivation } from "../worktrees";
import {
	applyNextPageLoaded,
	buildInitialGraphData,
	GraphDataSchema,
} from "./graph-data";
import { GraphSnapshotSchema, HistoryPageSchema } from "./graph-ipc-schemas";
import {
	resolveCommitHashForRowId,
	ROW_HEIGHT_PX,
	RowNavDirection,
	STICKY_HEADER_HEIGHT,
} from "./graph-selection";
import {
	computeVisibleRange,
	DEFAULT_VIEWPORT_HEIGHT,
	shouldLoadNextPage,
} from "./graph-viewport";

const GraphPhase = Schema.Literals(["loading", "ready", "error"]);

export const GraphViewModel = Schema.Struct({
	phase: GraphPhase,
	data: Schema.NullOr(GraphDataSchema),
	snapshotError: Schema.NullOr(CommandErrorSchema),
	reloadError: Schema.NullOr(CommandErrorSchema),
	nextPageError: Schema.NullOr(CommandErrorSchema),
	blockedNextPageOffset: Schema.NullOr(Schema.Finite),
	loadingNextPage: Schema.Boolean,
	reloading: Schema.Boolean,
	pendingReload: Schema.Boolean,
	skippedSupersededReload: Schema.Boolean,
	loadedPageCount: Schema.Finite,
	selectedRowId: Schema.NullOr(Schema.String),
	selectedCommitHash: Schema.NullOr(Schema.String),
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
	ReceivedRepositoryChanged: { repositoryId: Schema.String },
	SucceededLoadSnapshot: {
		snapshot: GraphSnapshotSchema,
		generation: Schema.Finite,
	},
	FailedLoadSnapshot: {
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	SucceededReloadGraph: {
		snapshot: GraphSnapshotSchema,
		extraPages: Schema.Array(HistoryPageSchema),
		generation: Schema.Finite,
	},
	FailedReloadGraph: {
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	DismissedReloadError: {},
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
		reloadError: null,
		nextPageError: null,
		blockedNextPageOffset: null,
		loadingNextPage: false,
		reloading: false,
		pendingReload: false,
		skippedSupersededReload: false,
		loadedPageCount: 0,
		selectedRowId: null,
		selectedCommitHash: null,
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
	const data = buildInitialGraphData(snapshot);
	const selectedRowId =
		model.selectedRowId !== null &&
		data.rows.some((row) => row.id === model.selectedRowId)
			? model.selectedRowId
			: null;
	const overflowStillExists =
		model.openOverflowRowId !== null &&
		data.rows.some((row) => row.id === model.openOverflowRowId);
	const hoverOverflowStillExists =
		model.hoverOverflowRowId !== null &&
		data.rows.some((row) => row.id === model.hoverOverflowRowId);

	return {
		...model,
		phase: "ready",
		data,
		snapshotError: null,
		reloadError: null,
		reloading: false,
		skippedSupersededReload: false,
		nextPageError: null,
		blockedNextPageOffset: null,
		loadingNextPage: false,
		loadedPageCount: 1,
		selectedRowId,
		selectedCommitHash: resolveCommitHashForRowId(data.rows, selectedRowId),
		openOverflowRowId: overflowStillExists ? model.openOverflowRowId : null,
		hoverOverflowRowId: hoverOverflowStillExists
			? model.hoverOverflowRowId
			: null,
		suppressedHoverOverflowRowId: null,
	};
}

export function applyReloadedGraph(
	model: GraphViewModel,
	snapshot: GraphSnapshot,
	extraPages: ReadonlyArray<HistoryPage>,
): GraphViewModel {
	let data = buildInitialGraphData(snapshot);
	for (const page of extraPages) {
		data = applyNextPageLoaded(data, page);
	}
	const selectionInLoadedRows =
		model.selectedRowId !== null &&
		data.rows.some((row) => row.id === model.selectedRowId);
	// If the commit was pushed past the loaded pages while more history exists,
	// retain its ID and commit hash until remaining pages load or history ends.
	const nextSelectedRowId =
		selectionInLoadedRows || data.hasMore ? model.selectedRowId : null;
	const nextSelectedCommitHash =
		nextSelectedRowId === null
			? null
			: (resolveCommitHashForRowId(data.rows, nextSelectedRowId) ??
				model.selectedCommitHash);
	const visibleContentHeight = Math.max(
		0,
		model.viewportHeight - STICKY_HEADER_HEIGHT,
	);
	const maxScrollTop = Math.max(
		0,
		data.rows.length * ROW_HEIGHT_PX - visibleContentHeight,
	);
	const nextScrollTop = Math.min(model.scrollTop, maxScrollTop);
	const scrollAdjusted = nextScrollTop !== model.scrollTop;

	return {
		...model,
		phase: "ready",
		data,
		snapshotError: null,
		reloadError: null,
		reloading: false,
		skippedSupersededReload: false,
		nextPageError: null,
		blockedNextPageOffset: null,
		loadingNextPage: false,
		loadedPageCount: 1 + extraPages.length,
		selectedRowId: nextSelectedRowId,
		selectedCommitHash: nextSelectedCommitHash,
		openOverflowRowId:
			model.openOverflowRowId !== null &&
			data.rows.some((row) => row.id === model.openOverflowRowId)
				? model.openOverflowRowId
				: null,
		hoverOverflowRowId:
			model.hoverOverflowRowId !== null &&
			data.rows.some((row) => row.id === model.hoverOverflowRowId)
				? model.hoverOverflowRowId
				: null,
		suppressedHoverOverflowRowId: null,
		scrollTop: nextScrollTop,
		keyboardScrollRevision: scrollAdjusted
			? model.keyboardScrollRevision + 1
			: model.keyboardScrollRevision,
	};
}

export function applyReloadFailure(
	model: GraphViewModel,
	error: CommandError,
	generation: number,
): GraphViewModel {
	if (generation !== model.requestGeneration) {
		return model;
	}
	if (model.data === null) {
		return {
			...model,
			phase: "error",
			snapshotError: error,
			reloading: false,
			loadingNextPage: false,
		};
	}
	return {
		...model,
		phase: "ready",
		reloadError: error,
		reloading: false,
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
	if (
		model.phase !== "ready" ||
		model.data === null ||
		model.reloading ||
		model.reloadError !== null
	) {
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
