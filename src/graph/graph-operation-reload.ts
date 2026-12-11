import {
	type OperationStateValue,
	readCompletedOperationRevision,
	readOperationGate,
} from "../components";
import type { CommandError, OperationActionResult } from "../ipc/bindings";
import { findConflictedEntries } from "./graph-conflict-state";
import type { GraphViewModel } from "./graph-view-model";
import { transitionRequestedReload } from "./graph-view-transitions";

function reloadAlreadyCoversMutation(
	model: GraphViewModel,
	completedRevision: number,
): boolean {
	return (
		model.reloading &&
		!model.pendingReload &&
		model.reloadingFromCompletedRevision !== null &&
		completedRevision > 0 &&
		model.reloadingFromCompletedRevision >= completedRevision
	);
}

function finishOperationAction(
	model: GraphViewModel,
	operations: OperationStateValue,
	repositoryId: string,
	fields: Partial<GraphViewModel>,
) {
	const completedRevision = readCompletedOperationRevision(
		operations,
		repositoryId,
	);
	const alreadyCovered = reloadAlreadyCoversMutation(model, completedRevision);
	const next = alreadyCovered
		? { model, action: null }
		: transitionRequestedReload(model);
	return {
		model: {
			...next.model,
			pendingOperationAction: null,
			operationDialog: null,
			autoOpenConflictArmed: false,
			lastSeenCompletedOperationRevision: alreadyCovered
				? Math.max(
						next.model.lastSeenCompletedOperationRevision,
						completedRevision,
					)
				: next.model.lastSeenCompletedOperationRevision,
			...fields,
		},
		action: next.action,
	};
}

export function applyOperationActionSuccess(
	model: GraphViewModel,
	operations: OperationStateValue,
	repositoryId: string,
	result: OperationActionResult,
) {
	const stoppedWithConflicts = result.outcome.kind === "stoppedWithConflicts";
	const completed = result.outcome.kind === "completed";
	const noticeAction = completed
		? "Autostash not applied"
		: "Operation completed with conflicts";
	return finishOperationAction(model, operations, repositoryId, {
		operationError: null,
		operationNotice:
			result.notice !== null
				? { action: noticeAction, message: result.notice }
				: null,
		openConflictViewOnReload: stoppedWithConflicts,
		conflictViewOpen: completed ? false : model.conflictViewOpen,
	});
}

export function reloadOnCompletedOperation(
	repositoryId: string,
	operations: OperationStateValue,
	model: GraphViewModel,
) {
	const completedRevision = readCompletedOperationRevision(
		operations,
		repositoryId,
	);
	if (completedRevision <= model.lastSeenCompletedOperationRevision) {
		if (
			readOperationGate(operations, repositoryId).busy &&
			model.data !== null &&
			!model.autoOpenConflictArmed &&
			findConflictedEntries(model.data.workingCopy.entries).length === 0
		) {
			return {
				model: { ...model, autoOpenConflictArmed: true },
				action: null,
			};
		}
		return null;
	}
	const shouldAutoOpen =
		model.autoOpenConflictArmed ||
		(model.data !== null &&
			findConflictedEntries(model.data.workingCopy.entries).length === 0);
	if (model.data === null && (model.phase === "loading" || model.reloading)) {
		return {
			model: {
				...model,
				pendingReload: true,
				autoOpenConflictArmed: false,
				openConflictViewOnReload: shouldAutoOpen,
				lastSeenCompletedOperationRevision: completedRevision,
			},
			action: null,
		};
	}
	const wasAlreadyReloading = model.reloading;
	const next = transitionRequestedReload(model);
	return {
		model: {
			...next.model,
			autoOpenConflictArmed: false,
			openConflictViewOnReload: shouldAutoOpen,
			lastSeenCompletedOperationRevision: completedRevision,
			reloadingFromCompletedRevision: wasAlreadyReloading
				? next.model.reloadingFromCompletedRevision
				: completedRevision,
		},
		action: next.action,
	};
}

export function applyOperationActionFailure(
	model: GraphViewModel,
	operations: OperationStateValue,
	repositoryId: string,
	actionLabel: string,
	error: CommandError,
) {
	return finishOperationAction(model, operations, repositoryId, {
		operationError: { action: actionLabel, error },
		operationNotice: null,
		openConflictViewOnReload: false,
	});
}
