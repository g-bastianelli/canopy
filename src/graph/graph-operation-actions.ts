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
import {
	OperationDialogState,
	type PendingOperationAction,
} from "./graph-operation-state";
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
			operationNotice: null,
		},
		cmd: ContinueOperation.make({
			repositoryId,
			expectedOperation: operation,
			expectedOperationIdentity: model.data.workingCopy.operationIdentity,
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

export function requestSkipOperationPatch(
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
	const { operation, operationIdentity, canSkipOperation, entries } =
		model.data.workingCopy;
	if (
		(operation !== "rebase" && operation !== "cherryPick") ||
		!canSkipOperation ||
		findConflictedEntries(entries).length > 0
	) {
		return null;
	}
	return {
		operationDialog: OperationDialogState.Skip({
			operation,
			operationIdentity,
		}),
		operationDialogRevision: model.operationDialogRevision + 1,
		operationError: null,
		operationNotice: null,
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
	const { operation, operationIdentity } = model.data.workingCopy;
	if (!isActiveRepositoryOperation(operation)) {
		return null;
	}
	return {
		operationDialog: OperationDialogState.Abort({
			operation,
			operationIdentity,
		}),
		operationDialogRevision: model.operationDialogRevision + 1,
		operationError: null,
		operationNotice: null,
	};
}

export function planConfirmedOperationDialog(
	model: GraphViewModel,
	repositoryId: string,
	operations: OperationStateValue,
	dialog: OperationDialogState,
) {
	if (
		readOperationGate(operations, repositoryId).busy ||
		model.pendingOperationAction !== null
	) {
		return null;
	}
	return OperationDialogState.match(dialog, {
		Skip: ({ operation, operationIdentity }) => {
			const actionLabel = operationActionLabel("skip", operation);
			return {
				patch: {
					pendingOperationAction: "skip" as const,
					operationDialog: null,
					operationError: null,
					operationNotice: null,
				},
				cmd: SkipOperation.make({
					repositoryId,
					expectedOperation: operation,
					expectedOperationIdentity: operationIdentity,
				}).pipe(
					Command.match({
						onSuccess: (result) =>
							GraphViewMessage.SucceededOperationAction({ result }),
						onFailure: (error) =>
							GraphViewMessage.FailedOperationAction({ actionLabel, error }),
					}),
				),
			};
		},
		Abort: ({ operation, operationIdentity }) => {
			const actionLabel = operationActionLabel("abort", operation);
			return {
				patch: {
					pendingOperationAction: "abort" as const,
					operationDialog: null,
					operationError: null,
					operationNotice: null,
				},
				cmd: AbortOperation.make({
					repositoryId,
					expectedOperation: operation,
					expectedOperationIdentity: operationIdentity,
				}).pipe(
					Command.match({
						onSuccess: (result) =>
							GraphViewMessage.SucceededOperationAction({ result }),
						onFailure: (error) =>
							GraphViewMessage.FailedOperationAction({ actionLabel, error }),
					}),
				),
			};
		},
	});
}

export function applyOperationActionSuccess(
	model: GraphViewModel,
	operations: OperationStateValue,
	repositoryId: string,
	result: OperationActionResult,
) {
	const next = model.reloading
		? { model, action: null }
		: transitionRequestedReload(model);
	const completedRevision = readCompletedOperationRevision(
		operations,
		repositoryId,
	);
	const stoppedWithConflicts = result.outcome.kind === "stoppedWithConflicts";
	const completed = result.outcome.kind === "completed";
	return {
		model: {
			...next.model,
			pendingOperationAction: null,
			operationDialog: null,
			operationError: null,
			operationNotice:
				result.notice !== null
					? {
							action: "Operation completed with conflicts",
							message: result.notice,
						}
					: null,
			autoOpenConflictArmed: false,
			openConflictViewOnReload: stoppedWithConflicts,
			conflictViewOpen: completed ? false : next.model.conflictViewOpen,
			lastSeenCompletedOperationRevision: Math.max(
				next.model.lastSeenCompletedOperationRevision,
				completedRevision,
			),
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
	operations: OperationStateValue,
	repositoryId: string,
	actionLabel: string,
	error: CommandError,
) {
	const next = model.reloading
		? { model, action: null }
		: transitionRequestedReload(model);
	const completedRevision = readCompletedOperationRevision(
		operations,
		repositoryId,
	);
	return {
		model: {
			...next.model,
			pendingOperationAction: null,
			operationDialog: null,
			operationError: { action: actionLabel, error },
			operationNotice: null,
			autoOpenConflictArmed: false,
			openConflictViewOnReload: false,
			lastSeenCompletedOperationRevision: Math.max(
				next.model.lastSeenCompletedOperationRevision,
				completedRevision,
			),
		},
		action: next.action,
	};
}
