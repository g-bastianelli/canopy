import { type OperationStateValue, readOperationGate } from "../components";
import type {
	DeleteLocalBranchResult,
	DeleteRemoteBranchResult,
} from "../ipc/bindings";
import { DeleteLocalBranch, DeleteRemoteBranch } from "./graph-branch-commands";
import { BranchDialogState } from "./graph-branch-state";
import type { GraphViewModel } from "./graph-view-model";
import { transitionRequestedReload } from "./graph-view-transitions";

function assertNeverDeleteResult(value: never): never {
	throw new Error(`Unexpected delete branch result: ${JSON.stringify(value)}`);
}

function assertNeverDeleteRemoteResult(value: never): never {
	throw new Error(
		`Unexpected delete remote branch result: ${JSON.stringify(value)}`,
	);
}

export function requestDeleteBranchPatch(
	model: GraphViewModel,
	operations: OperationStateValue,
	repositoryId: string,
	args: { readonly branchName: string; readonly isLossyName: boolean },
) {
	if (readOperationGate(operations, repositoryId).busy || args.isLossyName) {
		return { contextMenu: null };
	}
	return {
		contextMenu: null,
		branchError: null,
		branchDialogRevision: model.branchDialogRevision + 1,
		branchDialog: BranchDialogState.DeleteBranch({
			branchName: args.branchName,
			initialPlan: null,
			confirmationChanged: false,
		}),
	};
}

export function requestDeleteRemoteBranchPatch(
	model: GraphViewModel,
	operations: OperationStateValue,
	repositoryId: string,
	args: {
		readonly remote: string;
		readonly branch: string;
		readonly isLossyName: boolean;
	},
) {
	if (readOperationGate(operations, repositoryId).busy || args.isLossyName) {
		return { contextMenu: null };
	}
	return {
		contextMenu: null,
		branchError: null,
		branchDialogRevision: model.branchDialogRevision + 1,
		branchDialog: BranchDialogState.DeleteRemoteBranch({
			remote: args.remote,
			branch: args.branch,
			initialPlan: null,
			confirmationChanged: false,
		}),
	};
}

export function planConfirmedDeleteBranch(
	repositoryId: string,
	operations: OperationStateValue,
	args: {
		readonly branchName: string;
		readonly expectedTipHash: string;
		readonly expectedUnreachableCommitCount: number;
	},
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return null;
	}
	return DeleteLocalBranch.make({
		repositoryId,
		branchName: args.branchName,
		expectedTipHash: args.expectedTipHash,
		expectedUnreachableCommitCount: args.expectedUnreachableCommitCount,
	});
}

export function planConfirmedDeleteRemoteBranch(
	repositoryId: string,
	operations: OperationStateValue,
	args: {
		readonly remote: string;
		readonly branch: string;
		readonly expectedRemoteBranch: string;
		readonly expectedTipHash: string;
		readonly expectedUnreachableCommitCount: number;
	},
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return null;
	}
	return DeleteRemoteBranch.make({
		repositoryId,
		remote: args.remote,
		branch: args.branch,
		expectedRemoteBranch: args.expectedRemoteBranch,
		expectedTipHash: args.expectedTipHash,
		expectedUnreachableCommitCount: args.expectedUnreachableCommitCount,
	});
}

export function applyDeleteLocalBranchResult(
	model: GraphViewModel,
	result: DeleteLocalBranchResult,
) {
	switch (result.kind) {
		case "deleted": {
			const next = transitionRequestedReload(model);
			return result.configCleanupError === null
				? next
				: {
						model: {
							...next.model,
							branchError: {
								action: "Delete branch",
								error: result.configCleanupError,
								note: null,
							},
						},
						action: next.action,
					};
		}
		case "confirmationChanged": {
			return {
				model: {
					...model,
					branchDialog: BranchDialogState.DeleteBranch({
						branchName: result.branch,
						initialPlan: {
							kind: "confirm",
							branch: result.branch,
							tipHash: result.tipHash,
							unreachableCommitCount: result.unreachableCommitCount,
						},
						confirmationChanged: true,
					}),
					branchDialogRevision: model.branchDialogRevision + 1,
				},
				action: null,
			};
		}
		case "refusedCurrentBranch":
		case "refusedCheckedOutInWorktree": {
			return {
				model: {
					...model,
					branchDialog: BranchDialogState.DeleteBranch({
						branchName: result.branch,
						initialPlan: result,
						confirmationChanged: false,
					}),
					branchDialogRevision: model.branchDialogRevision + 1,
				},
				action: null,
			};
		}
		default: {
			return assertNeverDeleteResult(result);
		}
	}
}

export function applyDeleteRemoteBranchResult(
	model: GraphViewModel,
	result: DeleteRemoteBranchResult,
) {
	switch (result.kind) {
		case "deleted": {
			return transitionRequestedReload(model);
		}
		case "confirmationChanged": {
			return {
				model: {
					...model,
					branchDialog: BranchDialogState.DeleteRemoteBranch({
						remote: result.remote,
						branch: result.branch,
						initialPlan: {
							kind: "confirm",
							remote: result.remote,
							branch: result.branch,
							remoteBranch: result.remoteBranch,
							tipHash: result.tipHash,
							unreachableCommitCount: result.unreachableCommitCount,
						},
						confirmationChanged: true,
					}),
					branchDialogRevision: model.branchDialogRevision + 1,
				},
				action: null,
			};
		}
		case "refusedDefaultBranch": {
			return {
				model: {
					...model,
					branchDialog: BranchDialogState.DeleteRemoteBranch({
						remote: result.remote,
						branch: result.branch,
						initialPlan: result,
						confirmationChanged: false,
					}),
					branchDialogRevision: model.branchDialogRevision + 1,
				},
				action: null,
			};
		}
		default: {
			return assertNeverDeleteRemoteResult(result);
		}
	}
}
