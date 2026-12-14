import { type OperationStateValue, readOperationGate } from "../components";
import type { CommandError } from "../ipc/bindings";
import { AbortStashApply } from "./graph-stash-commands";
import type { GraphViewModel } from "./graph-view-model";
import { transitionRequestedReload } from "./graph-view-transitions";

export function requestAbortStashApplyPatch(
	model: GraphViewModel,
	operations: OperationStateValue,
	repositoryId: string,
) {
	const stashApply = model.data?.workingCopy.stashApply;
	if (
		stashApply === undefined ||
		model.abortingStashApply ||
		readOperationGate(operations, repositoryId).busy
	) {
		return null;
	}
	return {
		operationError: null,
		abortStashApplyDialog: stashApply,
		operationDialogRevision: model.operationDialogRevision + 1,
	};
}

export function planConfirmedAbortStashApply(
	model: GraphViewModel,
	operations: OperationStateValue,
	repositoryId: string,
	stashHash: string,
) {
	if (
		model.abortingStashApply ||
		readOperationGate(operations, repositoryId).busy ||
		model.data?.workingCopy.stashApply?.stashHash !== stashHash
	) {
		return null;
	}
	return {
		patch: {
			abortStashApplyDialog: null,
			abortingStashApply: true,
			operationError: null,
		},
		cmd: AbortStashApply.make({ repositoryId, stashHash }),
	};
}

function clearHeldStashApply(model: GraphViewModel): GraphViewModel {
	if (model.data?.workingCopy.stashApply === undefined) {
		return model;
	}
	const {
		entries,
		changedFileCount,
		operation,
		operationIdentity,
		canSkipOperation,
	} = model.data.workingCopy;
	return {
		...model,
		data: {
			...model.data,
			workingCopy: {
				entries,
				changedFileCount,
				operation,
				operationIdentity,
				canSkipOperation,
			},
		},
	};
}

export function applyAbortStashApplyOutcome(
	model: GraphViewModel,
	error: CommandError | null,
) {
	const baseModel = error === null ? clearHeldStashApply(model) : model;
	const next = transitionRequestedReload(baseModel);
	return {
		model: {
			...next.model,
			abortingStashApply: false,
			abortStashApplyDialog: null,
			operationError:
				error !== null ? { action: "Abort stash apply", error } : null,
		},
		action: next.action,
	};
}
