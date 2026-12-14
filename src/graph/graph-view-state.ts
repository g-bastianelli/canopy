import type {
	CommandError,
	GraphSnapshot,
	HistoryPage,
	WorkingCopyStatus,
} from "../ipc/bindings";
import { WORKING_COPY_ROW_ID } from "../working-copy";
import {
	resolveWorkingCopyEntrySelection,
	syncConflictStateAfterLoad,
} from "./graph-conflict-state";
import {
	applyNextPageLoaded,
	buildInitialGraphData,
	type GraphData,
	stashNodeId,
} from "./graph-data";
import { retainOperationDialog } from "./graph-operation-state";
import {
	resolveCommitHashForRowId,
	ROW_HEIGHT_PX,
	STICKY_HEADER_HEIGHT,
} from "./graph-selection";
import type { GraphViewModel } from "./graph-view-model";
import { computeVisibleRange } from "./graph-viewport";

function retainExistingRowId(
	rowId: string | null,
	data: GraphData,
): string | null {
	return rowId !== null && data.rows.some((row) => row.id === rowId)
		? rowId
		: null;
}

export function applySnapshotLoaded(
	model: GraphViewModel,
	snapshot: GraphSnapshot,
	workingCopy: WorkingCopyStatus,
	workingCopyError: CommandError | null,
): GraphViewModel {
	const data = buildInitialGraphData(snapshot, workingCopy);
	const selectedRowId =
		model.selectedRowId !== null &&
		data.rows.some((row) => row.id === model.selectedRowId)
			? model.selectedRowId
			: null;
	const openOverflowRowId = retainExistingRowId(model.openOverflowRowId, data);
	const hoverOverflowRowId = retainExistingRowId(
		model.hoverOverflowRowId,
		data,
	);
	const conflictSync = syncConflictStateAfterLoad(
		model,
		workingCopy,
		resolveWorkingCopyEntrySelection(
			selectedRowId,
			model.selectedWorkingCopyEntryKey,
			workingCopy,
		),
	);

	return {
		...model,
		phase: "ready",
		data,
		snapshotError: null,
		reloadError: null,
		workingCopyError,
		reloading: false,
		skippedSupersededReload: false,
		nextPageError: null,
		blockedNextPageOffset: null,
		loadingNextPage: false,
		loadedPageCount: 1,
		selectedRowId,
		selectedCommitHash: resolveCommitHashForRowId(data.rows, selectedRowId),
		selectedWorkingCopyEntryKey: conflictSync.selectedWorkingCopyEntryKey,
		conflictViewOpen: conflictSync.conflictViewOpen,
		conflictStepRevision: conflictSync.conflictStepRevision,
		conflictDraftsByKey: conflictSync.conflictDraftsByKey,
		openConflictViewOnReload: false,
		reloadingFromCompletedRevision: null,
		operationDialog: retainOperationDialog(model.operationDialog, workingCopy),
		rebaseDialog: workingCopy.operation === "none" ? model.rebaseDialog : null,
		workingCopyDialogOpen:
			selectedRowId === WORKING_COPY_ROW_ID
				? model.workingCopyDialogOpen
				: false,
		openOverflowRowId,
		hoverOverflowRowId,
		suppressedHoverOverflowRowId: null,
		workingCopyRevision: model.workingCopyRevision + 1,
	};
}

function resolveReloadedRowSelection(
	model: GraphViewModel,
	data: GraphData,
	effectiveWorkingCopy: WorkingCopyStatus,
): {
	readonly selectedRowId: string | null;
	readonly selectedCommitHash: string | null;
} {
	const selectedRowId = model.selectedRowId;
	if (selectedRowId === null) {
		return { selectedRowId: null, selectedCommitHash: null };
	}
	const inLoadedRows = data.rows.some((row) => row.id === selectedRowId);
	const workingCopyStillDirty =
		selectedRowId !== WORKING_COPY_ROW_ID ||
		(effectiveWorkingCopy.changedFileCount > 0 &&
			effectiveWorkingCopy.entries.length > 0);
	const stashStillExists =
		!selectedRowId.startsWith("stash:") ||
		data.stashes.some(
			(stash) => `stash:${stashNodeId(stash)}` === selectedRowId,
		);
	const nextSelectedRowId =
		inLoadedRows || (data.hasMore && workingCopyStillDirty && stashStillExists)
			? selectedRowId
			: null;
	const nextSelectedCommitHash =
		nextSelectedRowId === null
			? null
			: (resolveCommitHashForRowId(data.rows, nextSelectedRowId) ??
				model.selectedCommitHash);
	return {
		selectedRowId: nextSelectedRowId,
		selectedCommitHash: nextSelectedCommitHash,
	};
}

export function applyReloadedGraph(
	model: GraphViewModel,
	snapshot: GraphSnapshot,
	extraPages: ReadonlyArray<HistoryPage>,
	workingCopy: WorkingCopyStatus,
	workingCopyError: CommandError | null,
): GraphViewModel {
	const effectiveWorkingCopy =
		workingCopyError !== null && model.data !== null
			? model.data.workingCopy
			: workingCopy;
	let data = buildInitialGraphData(snapshot, effectiveWorkingCopy);
	for (const page of extraPages) {
		data = applyNextPageLoaded(data, page);
	}
	const {
		selectedRowId: nextSelectedRowId,
		selectedCommitHash: nextSelectedCommitHash,
	} = resolveReloadedRowSelection(model, data, effectiveWorkingCopy);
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
	const conflictSync = syncConflictStateAfterLoad(
		model,
		effectiveWorkingCopy,
		resolveWorkingCopyEntrySelection(
			nextSelectedRowId,
			model.selectedWorkingCopyEntryKey,
			effectiveWorkingCopy,
		),
		model.data?.workingCopy ?? null,
	);

	return {
		...model,
		phase: "ready",
		data,
		snapshotError: null,
		reloadError: null,
		workingCopyError,
		reloading: false,
		skippedSupersededReload: false,
		nextPageError: null,
		blockedNextPageOffset: null,
		loadingNextPage: false,
		loadedPageCount: 1 + extraPages.length,
		selectedRowId: nextSelectedRowId,
		selectedCommitHash: nextSelectedCommitHash,
		selectedWorkingCopyEntryKey: conflictSync.selectedWorkingCopyEntryKey,
		conflictViewOpen: conflictSync.conflictViewOpen,
		conflictStepRevision: conflictSync.conflictStepRevision,
		conflictDraftsByKey: conflictSync.conflictDraftsByKey,
		openConflictViewOnReload: model.pendingReload
			? model.openConflictViewOnReload
			: false,
		reloadingFromCompletedRevision: null,
		operationDialog: retainOperationDialog(
			model.operationDialog,
			effectiveWorkingCopy,
		),
		rebaseDialog:
			effectiveWorkingCopy.operation === "none" ? model.rebaseDialog : null,
		workingCopyDialogOpen:
			nextSelectedRowId === WORKING_COPY_ROW_ID
				? model.workingCopyDialogOpen
				: false,
		openOverflowRowId: retainExistingRowId(model.openOverflowRowId, data),
		hoverOverflowRowId: retainExistingRowId(model.hoverOverflowRowId, data),
		suppressedHoverOverflowRowId: null,
		scrollTop: nextScrollTop,
		keyboardScrollRevision: scrollAdjusted
			? model.keyboardScrollRevision + 1
			: model.keyboardScrollRevision,
		workingCopyRevision:
			workingCopyError === null
				? model.workingCopyRevision + 1
				: model.workingCopyRevision,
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
			reloadingFromCompletedRevision: null,
		};
	}
	return {
		...model,
		phase: "ready",
		reloadError: error,
		reloading: false,
		reloadingFromCompletedRevision: null,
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

export const CLEARED_SELECTION_PATCH = {
	selectedRowId: null,
	selectedCommitHash: null,
	selectedWorkingCopyEntryKey: null,
	workingCopyDialogOpen: false,
	conflictViewOpen: false,
} as const;

export function selectRowPatch(model: GraphViewModel, rowId: string) {
	return {
		selectedRowId: rowId,
		selectedCommitHash: resolveCommitHashForRowId(model.data?.rows, rowId),
		selectedWorkingCopyEntryKey:
			rowId === WORKING_COPY_ROW_ID ? model.selectedWorkingCopyEntryKey : null,
		workingCopyDialogOpen:
			rowId === WORKING_COPY_ROW_ID ? model.workingCopyDialogOpen : false,
		conflictViewOpen:
			rowId === WORKING_COPY_ROW_ID ? model.conflictViewOpen : false,
		openOverflowRowId: null,
		hoverOverflowRowId: null,
		suppressedHoverOverflowRowId: null,
	};
}

export function applyNextPageToModel(
	model: GraphViewModel,
	page: HistoryPage,
): GraphViewModel | null {
	if (model.data === null) {
		return null;
	}
	const nextData = applyNextPageLoaded(model.data, page);
	const selectionStillExists =
		model.selectedRowId !== null &&
		nextData.rows.some((row) => row.id === model.selectedRowId);
	const nextSelectedRowId =
		selectionStillExists || nextData.hasMore ? model.selectedRowId : null;
	return {
		...model,
		data: nextData,
		loadedPageCount: model.loadedPageCount + 1,
		loadingNextPage: false,
		nextPageError: null,
		blockedNextPageOffset: null,
		selectedRowId: nextSelectedRowId,
		selectedCommitHash:
			nextSelectedRowId === null
				? null
				: (resolveCommitHashForRowId(nextData.rows, nextSelectedRowId) ??
					model.selectedCommitHash),
		selectedWorkingCopyEntryKey:
			nextSelectedRowId === WORKING_COPY_ROW_ID
				? model.selectedWorkingCopyEntryKey
				: null,
	};
}

export function applyNextPageFailure(
	model: GraphViewModel,
	error: CommandError,
	generation: number,
): GraphViewModel {
	if (generation !== model.nextPageGeneration) {
		return model;
	}
	return {
		...model,
		loadingNextPage: false,
		nextPageError: error,
		blockedNextPageOffset: model.data?.nextOffset ?? null,
	};
}
