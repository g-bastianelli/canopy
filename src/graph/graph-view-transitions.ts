import type {
	CommandError,
	GraphSnapshot,
	HistoryPage,
	WorkingCopyStatus,
} from "../ipc/bindings";
import { WORKING_COPY_ROW_ID } from "../working-copy";
import { needsNextPage } from "./graph-data";
import {
	resolveCommitHashForRowId,
	resolveCommitHashSelection,
	resolveRowNavSelection,
	type RowNavDirection,
} from "./graph-selection";
import type { GraphViewModel } from "./graph-view-model";
import {
	applyNextPageFailure,
	applyNextPageToModel,
	applyReloadedGraph,
	applyReloadFailure,
	applySnapshotLoaded,
} from "./graph-view-state";

export type GraphTransitionAction =
	| {
			readonly kind: "loadSnapshot";
			readonly generation: number;
	  }
	| {
			readonly kind: "reloadPages";
			readonly pageCount: number;
			readonly generation: number;
	  }
	| {
			readonly kind: "loadNextPage";
			readonly offset: number;
			readonly generation: number;
	  };

export interface GraphTransitionPlan {
	readonly model: GraphViewModel;
	readonly action: GraphTransitionAction | null;
	readonly focusSelectedRow?: boolean;
}

function startInitialSnapshot(model: GraphViewModel): GraphTransitionPlan {
	const generation = model.requestGeneration + 1;
	return {
		model: {
			...model,
			phase: "loading",
			snapshotError: null,
			reloadError: null,
			reloading: false,
			pendingReload: false,
			skippedSupersededReload: false,
			loadingNextPage: false,
			nextPageError: null,
			blockedNextPageOffset: null,
			openOverflowRowId: null,
			hoverOverflowRowId: null,
			suppressedHoverOverflowRowId: null,
			requestGeneration: generation,
			reloadingFromCompletedRevision: null,
		},
		action: { kind: "loadSnapshot", generation },
	};
}

function startReloadPages(
	model: GraphViewModel,
	clearReloadError: boolean,
	skippedSupersededReload = false,
): GraphTransitionPlan {
	const generation = model.requestGeneration + 1;
	const nextPageGeneration = model.nextPageGeneration + 1;
	return {
		model: {
			...model,
			reloading: true,
			pendingReload: false,
			skippedSupersededReload,
			reloadError: clearReloadError ? null : model.reloadError,
			loadingNextPage: false,
			nextPageError: null,
			blockedNextPageOffset: null,
			openOverflowRowId: null,
			hoverOverflowRowId: null,
			suppressedHoverOverflowRowId: null,
			requestGeneration: generation,
			nextPageGeneration,
			reloadingFromCompletedRevision: null,
		},
		action: {
			kind: "reloadPages",
			pageCount: Math.max(1, model.loadedPageCount),
			generation,
		},
	};
}

export function planNextPageTransition(
	nextModel: GraphViewModel,
	focusSelectedRow = false,
): GraphTransitionPlan {
	const offset = needsNextPage(nextModel);
	if (offset === null) {
		return { model: nextModel, action: null, focusSelectedRow };
	}
	const generation = nextModel.nextPageGeneration + 1;
	return {
		model: {
			...nextModel,
			loadingNextPage: true,
			nextPageError: null,
			nextPageGeneration: generation,
		},
		action: { kind: "loadNextPage", offset, generation },
		focusSelectedRow,
	};
}

export function transitionRequestedReload(
	model: GraphViewModel,
): GraphTransitionPlan {
	if (model.data === null || model.data.rows.length === 0) {
		if (model.phase === "loading" || model.reloading) {
			return { model, action: null };
		}
		return startInitialSnapshot(model);
	}
	if (model.reloading) {
		return {
			model: { ...model, pendingReload: true, reloadError: null },
			action: null,
		};
	}
	return startReloadPages(model, true);
}

export function transitionRepositoryChanged(
	model: GraphViewModel,
	propsRepositoryId: string,
	eventRepositoryId: string,
): GraphTransitionPlan {
	if (eventRepositoryId !== propsRepositoryId) {
		return { model, action: null };
	}
	if ((model.phase === "loading" && model.data === null) || model.reloading) {
		return { model: { ...model, pendingReload: true }, action: null };
	}
	if (model.data === null) {
		return startInitialSnapshot(model);
	}
	return startReloadPages(model, false);
}

export function transitionSucceededLoadSnapshot(
	model: GraphViewModel,
	payload: {
		readonly snapshot: GraphSnapshot;
		readonly workingCopy: WorkingCopyStatus;
		readonly workingCopyError: CommandError | null;
		readonly generation: number;
	},
): GraphTransitionPlan {
	if (payload.generation !== model.requestGeneration) {
		return { model, action: null };
	}
	const loadedModel = applySnapshotLoaded(
		model,
		payload.snapshot,
		payload.workingCopy,
		payload.workingCopyError,
	);
	return model.pendingReload
		? startReloadPages(loadedModel, true)
		: planNextPageTransition(loadedModel);
}

export function transitionFailedLoadSnapshot(
	model: GraphViewModel,
	error: CommandError,
	generation: number,
): GraphTransitionPlan {
	if (generation !== model.requestGeneration) {
		return { model, action: null };
	}
	if (model.pendingReload) {
		return startInitialSnapshot(model);
	}
	return {
		model: {
			...model,
			phase: "error",
			snapshotError: error,
			loadingNextPage: false,
		},
		action: null,
	};
}

export function transitionSucceededReloadGraph(
	model: GraphViewModel,
	payload: {
		readonly snapshot: GraphSnapshot;
		readonly extraPages: ReadonlyArray<HistoryPage>;
		readonly workingCopy: WorkingCopyStatus;
		readonly workingCopyError: CommandError | null;
		readonly generation: number;
	},
): GraphTransitionPlan {
	if (payload.generation !== model.requestGeneration) {
		return { model, action: null };
	}
	if (
		model.pendingReload &&
		(!model.skippedSupersededReload ||
			(payload.snapshot.history.commits.length === 0 &&
				model.data !== null &&
				model.data.commits.length > 0))
	) {
		return startReloadPages(model, false, true);
	}
	const updated = applyReloadedGraph(
		model,
		payload.snapshot,
		payload.extraPages,
		payload.workingCopy,
		payload.workingCopyError,
	);
	return model.pendingReload
		? startReloadPages(updated, false, false)
		: planNextPageTransition(updated);
}

export function transitionFailedReloadGraph(
	model: GraphViewModel,
	error: CommandError,
	generation: number,
): GraphTransitionPlan {
	if (generation !== model.requestGeneration) {
		return { model, action: null };
	}
	const failedModel = applyReloadFailure(model, error, generation);
	if (model.pendingReload) {
		return startReloadPages(failedModel, false);
	}
	// Do not resume pagination while reloadError is active because the retained
	// nextOffset may be invalidated relative to the changed repository history.
	return { model: failedModel, action: null };
}

function applyRowSelectionPlan(
	model: GraphViewModel,
	selection: { readonly rowId: string; readonly scrollTop: number } | null,
): GraphTransitionPlan {
	if (selection === null || model.data === null) {
		return { model, action: null };
	}
	const scrollChanged = selection.scrollTop !== model.scrollTop;
	const nextModel: GraphViewModel = {
		...model,
		selectedRowId: selection.rowId,
		reviewOpen: model.reviewOpen && !selection.rowId.startsWith("stash:"),
		selectedCommitHash: resolveCommitHashForRowId(
			model.data.rows,
			selection.rowId,
		),
		selectedWorkingCopyEntryKey:
			selection.rowId === WORKING_COPY_ROW_ID
				? model.selectedWorkingCopyEntryKey
				: null,
		openOverflowRowId: null,
		hoverOverflowRowId: null,
		suppressedHoverOverflowRowId: null,
		scrollTop: selection.scrollTop,
		keyboardScrollRevision: scrollChanged
			? model.keyboardScrollRevision + 1
			: model.keyboardScrollRevision,
	};
	return planNextPageTransition(nextModel, true);
}

export function transitionRowNav(
	model: GraphViewModel,
	direction: RowNavDirection,
): GraphTransitionPlan {
	if (model.data === null) {
		return { model, action: null };
	}
	return applyRowSelectionPlan(
		model,
		resolveRowNavSelection(
			model.data.rows,
			model.selectedRowId,
			direction,
			model.scrollTop,
			model.viewportHeight,
		),
	);
}

export function transitionSelectedParentCommit(
	model: GraphViewModel,
	hash: string,
): GraphTransitionPlan {
	if (model.data === null) {
		return { model, action: null };
	}
	return applyRowSelectionPlan(
		model,
		resolveCommitHashSelection(
			model.data.rows,
			hash,
			model.scrollTop,
			model.viewportHeight,
		),
	);
}

export function transitionSucceededNextPage(
	model: GraphViewModel,
	page: HistoryPage,
	generation: number,
): GraphTransitionPlan {
	if (generation !== model.nextPageGeneration) {
		return { model, action: null };
	}
	const updated = applyNextPageToModel(model, page);
	return updated === null
		? { model, action: null }
		: planNextPageTransition(updated);
}

export function transitionFailedNextPage(
	model: GraphViewModel,
	error: CommandError,
	generation: number,
): GraphViewModel {
	return applyNextPageFailure(model, error, generation);
}

export function transitionRetriedNextPage(
	model: GraphViewModel,
): GraphTransitionPlan {
	if (
		model.data === null ||
		model.data.nextOffset === null ||
		model.loadingNextPage
	) {
		return { model, action: null };
	}
	const generation = model.nextPageGeneration + 1;
	return {
		model: {
			...model,
			loadingNextPage: true,
			nextPageError: null,
			blockedNextPageOffset: null,
			nextPageGeneration: generation,
		},
		action: {
			kind: "loadNextPage",
			offset: model.data.nextOffset,
			generation,
		},
	};
}
