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

export function applyAbortStashApplyOutcome(
	model: GraphViewModel,
	error: CommandError | null,
) {
	const next = transitionRequestedReload(model);
	return {
		model: {
			...next.model,
			abortingStashApply: false,
			operationError:
				error !== null ? { action: "Abort stash apply", error } : null,
		},
		action: next.action,
	};
}
