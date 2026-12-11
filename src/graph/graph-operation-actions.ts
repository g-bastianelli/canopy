import { Command } from "effect/ui";
import {
	type OperationStateValue,
	readCompletedOperationRevision,
	readOperationGate,
} from "../components";
import {
	AbortOperation,
	type ActiveRepositoryOperation,
	ContinueOperation,
	formatOperationNoun,
	isActiveRepositoryOperation,
	SkipOperation,
} from "../history";
import type { CommandError, OperationActionResult } from "../ipc/bindings";
import { findConflictedEntries } from "./graph-conflict-state";
import type { PendingOperationAction } from "./graph-operation-state";
import { GraphViewMessage, type GraphViewModel } from "./graph-view-model";
import { transitionRequestedReload } from "./graph-view-transitions";

function assertNeverAction(value: never): never {
	throw new Error(`Unexpected operation action: ${JSON.stringify(value)}`);
}

function operationActionLabel(
	action: PendingOperationAction,
	operation: ActiveRepositoryOperation,
): string {
	const noun = formatOperationNoun(operation);
	switch (action) {
		case "continue": {
			return `Continue ${noun}`;
		}
		case "skip": {
			return `Skip ${noun}`;
		}
		case "abort": {
			return `Abort ${noun}`;
		}
		default: {
			return assertNeverAction(action);
		}
	}
}

export function planContinueOperation(
	model: GraphViewModel,
	repositoryId: string,
	operations: OperationStateValue,
) {
	if (
		readOperationGate(operations, repositoryId).busy ||
		model.pendingOperationAction !== null ||
		model.data === null
	) {
		return null;
	}
	const operation = model.data.workingCopy.operation;
	if (!isActiveRepositoryOperation(operation)) {
		return null;
	}
	if (findConflictedEntries(model.data.workingCopy.entries).length > 0) {
		return null;
	}
	const actionLabel = operationActionLabel("continue", operation);
	return {
		patch: {
			pendingOperationAction: "continue" as const,
			operationError: null,
		},
		cmd: ContinueOperation.make({
			repositoryId,
			expectedOperation: operation,
		}).pipe(
			Command.match({
				onSuccess: (result) =>
					GraphViewMessage.SucceededOperationAction({ result }),
				onFailure: (error) =>
					GraphViewMessage.FailedOperationAction({ actionLabel, error }),
			}),
		),
	};
}

export function planSkipOperation(
	model: GraphViewModel,
	repositoryId: string,
	operations: OperationStateValue,
) {
	if (
		readOperationGate(operations, repositoryId).busy ||
		model.pendingOperationAction !== null ||
		model.data === null
	) {
		return null;
	}
	const { operation, canSkipOperation, entries } = model.data.workingCopy;
	if (
		(operation !== "rebase" && operation !== "cherryPick") ||
		!canSkipOperation ||
		findConflictedEntries(entries).length > 0
	) {
		return null;
	}
	const actionLabel = operationActionLabel("skip", operation);
	return {
		patch: {
			pendingOperationAction: "skip" as const,
			operationError: null,
		},
		cmd: SkipOperation.make({
			repositoryId,
			expectedOperation: operation,
		}).pipe(
			Command.match({
				onSuccess: (result) =>
					GraphViewMessage.SucceededOperationAction({ result }),
				onFailure: (error) =>
					GraphViewMessage.FailedOperationAction({ actionLabel, error }),
			}),
		),
	};
}

export function requestAbortOperationPatch(
	model: GraphViewModel,
	repositoryId: string,
	operations: OperationStateValue,
) {
	if (
		readOperationGate(operations, repositoryId).busy ||
		model.pendingOperationAction !== null ||
		model.data === null
	) {
		return null;
	}
	const operation = model.data.workingCopy.operation;
	if (!isActiveRepositoryOperation(operation)) {
		return null;
	}
	return {
		abortOperationDialog: { operation },
		abortOperationDialogRevision: model.abortOperationDialogRevision + 1,
		operationError: null,
	};
}

export function planConfirmedAbortOperation(
	model: GraphViewModel,
	repositoryId: string,
	operations: OperationStateValue,
	operation: ActiveRepositoryOperation,
) {
	if (
		readOperationGate(operations, repositoryId).busy ||
		model.pendingOperationAction !== null
	) {
		return null;
	}
	const actionLabel = operationActionLabel("abort", operation);
	return {
		patch: {
			pendingOperationAction: "abort" as const,
			abortOperationDialog: null,
			operationError: null,
		},
		cmd: AbortOperation.make({
			repositoryId,
			expectedOperation: operation,
		}).pipe(
			Command.match({
				onSuccess: (result) =>
					GraphViewMessage.SucceededOperationAction({ result }),
				onFailure: (error) =>
					GraphViewMessage.FailedOperationAction({ actionLabel, error }),
			}),
		),
	};
}

export function applyOperationActionSuccess(
	model: GraphViewModel,
	result: OperationActionResult,
) {
	const next = transitionRequestedReload(model);
	const stoppedWithConflicts = result.outcome.kind === "stoppedWithConflicts";
	const completed = result.outcome.kind === "completed";
	return {
		model: {
			...next.model,
			pendingOperationAction: null,
			abortOperationDialog: null,
			operationError: null,
			autoOpenConflictArmed: false,
			openConflictViewOnReload: stoppedWithConflicts,
			conflictViewOpen: completed ? false : next.model.conflictViewOpen,
		},
		action: next.action,
	};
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
	const next = transitionRequestedReload(model);
	return {
		model: {
			...next.model,
			autoOpenConflictArmed: false,
			openConflictViewOnReload: shouldAutoOpen,
			lastSeenCompletedOperationRevision: completedRevision,
		},
		action: next.action,
	};
}

export function applyOperationActionFailure(
	model: GraphViewModel,
	actionLabel: string,
	error: CommandError,
) {
	const next = transitionRequestedReload(model);
	return {
		model: {
			...next.model,
			pendingOperationAction: null,
			abortOperationDialog: null,
			operationError: { action: actionLabel, error },
			autoOpenConflictArmed: false,
			openConflictViewOnReload: false,
		},
		action: next.action,
	};
}
