import type {
	CommandError,
	GraphSnapshot,
	HistoryPage,
	WorkingCopyStatus,
} from "../ipc/bindings";
import { WORKING_COPY_ROW_ID, workingCopyEntryKey } from "../working-copy";
import { applyNextPageLoaded, buildInitialGraphData } from "./graph-data";
import {
	resolveCommitHashForRowId,
	ROW_HEIGHT_PX,
	STICKY_HEADER_HEIGHT,
} from "./graph-selection";
import type { GraphViewModel } from "./graph-view-model";
import { computeVisibleRange } from "./graph-viewport";

function resolveWorkingCopyEntrySelection(
	selectedRowId: string | null,
	selectedEntryKey: string | null,
	workingCopy: WorkingCopyStatus,
): string | null {
	if (selectedRowId !== WORKING_COPY_ROW_ID || selectedEntryKey === null) {
		return null;
	}
	return workingCopy.entries.some(
		(entry) => workingCopyEntryKey(entry) === selectedEntryKey,
	)
		? selectedEntryKey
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
		workingCopyError,
		reloading: false,
		skippedSupersededReload: false,
		nextPageError: null,
		blockedNextPageOffset: null,
		loadingNextPage: false,
		loadedPageCount: 1,
		selectedRowId,
		selectedCommitHash: resolveCommitHashForRowId(data.rows, selectedRowId),
		selectedWorkingCopyEntryKey: resolveWorkingCopyEntrySelection(
			selectedRowId,
			model.selectedWorkingCopyEntryKey,
			workingCopy,
		),
		workingCopyDialogOpen:
			selectedRowId === WORKING_COPY_ROW_ID
				? model.workingCopyDialogOpen
				: false,
		openOverflowRowId: overflowStillExists ? model.openOverflowRowId : null,
		hoverOverflowRowId: hoverOverflowStillExists
			? model.hoverOverflowRowId
			: null,
		suppressedHoverOverflowRowId: null,
		workingCopyRevision: model.workingCopyRevision + 1,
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
	const selectionInLoadedRows =
		model.selectedRowId !== null &&
		data.rows.some((row) => row.id === model.selectedRowId);
	const workingCopyStillDirty =
		model.selectedRowId !== WORKING_COPY_ROW_ID ||
		(effectiveWorkingCopy.changedFileCount > 0 &&
			effectiveWorkingCopy.entries.length > 0);
	// If the commit was pushed past the loaded pages while more history exists,
	// retain its ID and commit hash until remaining pages load or history ends.
	const nextSelectedRowId =
		selectionInLoadedRows || (data.hasMore && workingCopyStillDirty)
			? model.selectedRowId
			: null;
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
		workingCopyError,
		reloading: false,
		skippedSupersededReload: false,
		nextPageError: null,
		blockedNextPageOffset: null,
		loadingNextPage: false,
		loadedPageCount: 1 + extraPages.length,
		selectedRowId: nextSelectedRowId,
		selectedCommitHash: nextSelectedCommitHash,
		selectedWorkingCopyEntryKey: resolveWorkingCopyEntrySelection(
			nextSelectedRowId,
			model.selectedWorkingCopyEntryKey,
			effectiveWorkingCopy,
		),
		workingCopyDialogOpen:
			nextSelectedRowId === WORKING_COPY_ROW_ID
				? model.workingCopyDialogOpen
				: false,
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

export function selectRowPatch(model: GraphViewModel, rowId: string) {
	return {
		selectedRowId: rowId,
		selectedCommitHash: resolveCommitHashForRowId(model.data?.rows, rowId),
		selectedWorkingCopyEntryKey:
			rowId === WORKING_COPY_ROW_ID ? model.selectedWorkingCopyEntryKey : null,
		workingCopyDialogOpen:
			rowId === WORKING_COPY_ROW_ID ? model.workingCopyDialogOpen : false,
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
