import { Command } from "effect/ui";
import { type OperationStateValue, readOperationGate } from "../components";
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

function buildOperationActionPlan(
	action: PendingOperationAction,
	operation: ActiveRepositoryOperation,
	operationIdentity: string | null,
	repositoryId: string,
	clearDialog: boolean,
) {
	const actionLabel = operationActionLabel(action, operation);
	const matcher = Command.match({
		onSuccess: (result: OperationActionResult) =>
			GraphViewMessage.SucceededOperationAction({ result }),
		onFailure: (error: CommandError) =>
			GraphViewMessage.FailedOperationAction({ actionLabel, error }),
	});
	const args = {
		repositoryId,
		expectedOperation: operation,
		expectedOperationIdentity: operationIdentity,
	};
	const cmd = (() => {
		switch (action) {
			case "continue": {
				return ContinueOperation.make(args).pipe(matcher);
			}
			case "skip": {
				return SkipOperation.make({
					...args,
					expectedOperation: operation === "merge" ? "rebase" : operation,
				}).pipe(matcher);
			}
			case "abort": {
				return AbortOperation.make(args).pipe(matcher);
			}
			default: {
				return assertNeverAction(action);
			}
		}
	})();
	return {
		kind: "run" as const,
		patch: {
			pendingOperationAction: action,
			...(clearDialog ? { operationDialog: null } : {}),
			operationError: null,
			operationNotice: null,
		},
		cmd,
	};
}

function activeWorkingCopyForBannerAction(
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
	return model.data.workingCopy;
}

function openOperationDialogPatch(
	model: GraphViewModel,
	dialog: OperationDialogState,
) {
	return {
		operationDialog: dialog,
		operationDialogRevision: model.operationDialogRevision + 1,
		operationError: null,
		operationNotice: null,
	};
}

export function planContinueOperation(
	model: GraphViewModel,
	repositoryId: string,
	operations: OperationStateValue,
) {
	const workingCopy = activeWorkingCopyForBannerAction(
		model,
		repositoryId,
		operations,
	);
	if (workingCopy === null) {
		return null;
	}
	const { operation, operationIdentity, canSkipOperation, entries } =
		workingCopy;
	if (
		!isActiveRepositoryOperation(operation) ||
		findConflictedEntries(entries).length > 0
	) {
		return null;
	}
	if (operation === "rebase" && canSkipOperation) {
		return {
			kind: "confirmEmptyRebase" as const,
			patch: openOperationDialogPatch(
				model,
				OperationDialogState.ContinueEmptyRebase({
					operation: "rebase",
					operationIdentity,
				}),
			),
		};
	}
	return buildOperationActionPlan(
		"continue",
		operation,
		operationIdentity,
		repositoryId,
		false,
	);
}

export function requestSkipOperationPatch(
	model: GraphViewModel,
	repositoryId: string,
	operations: OperationStateValue,
) {
	const workingCopy = activeWorkingCopyForBannerAction(
		model,
		repositoryId,
		operations,
	);
	if (workingCopy === null) {
		return null;
	}
	const { operation, operationIdentity, canSkipOperation, entries } =
		workingCopy;
	if (
		(operation !== "rebase" && operation !== "cherryPick") ||
		!canSkipOperation ||
		findConflictedEntries(entries).length > 0
	) {
		return null;
	}
	return openOperationDialogPatch(
		model,
		OperationDialogState.Skip({ operation, operationIdentity }),
	);
}

export function requestAbortOperationPatch(
	model: GraphViewModel,
	repositoryId: string,
	operations: OperationStateValue,
) {
	const workingCopy = activeWorkingCopyForBannerAction(
		model,
		repositoryId,
		operations,
	);
	if (
		workingCopy === null ||
		!isActiveRepositoryOperation(workingCopy.operation)
	) {
		return null;
	}
	return openOperationDialogPatch(
		model,
		OperationDialogState.Abort({
			operation: workingCopy.operation,
			operationIdentity: workingCopy.operationIdentity,
		}),
	);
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
		Skip: ({ operation, operationIdentity }) =>
			buildOperationActionPlan(
				"skip",
				operation,
				operationIdentity,
				repositoryId,
				true,
			),
		Abort: ({ operation, operationIdentity }) =>
			buildOperationActionPlan(
				"abort",
				operation,
				operationIdentity,
				repositoryId,
				true,
			),
		ContinueEmptyRebase: ({ operation, operationIdentity }) =>
			buildOperationActionPlan(
				"continue",
				operation,
				operationIdentity,
				repositoryId,
				true,
			),
	});
}
