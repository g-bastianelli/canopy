import { Subscription } from "effect/ui";
import { HtmlSubscription } from "effect/ui/html";
import {
	BranchContextMenuTarget,
	focusBranchContextMenuCommand,
} from "../branches";
import {
	type OperationStateValue,
	readCompletedOperationRevision,
	readOperationGate,
} from "../components";
import type {
	CommandError,
	CreateBranchResult,
	DeleteLocalBranchResult,
} from "../ipc/bindings";
import { CreateBranch, DeleteLocalBranch } from "./graph-branch-commands";
import {
	BranchContextMenuOpener,
	BranchDialogState,
} from "./graph-branch-state";
import { repositoryChangesStream } from "./graph-reload-command";
import { GraphViewMessage, type GraphViewModel } from "./graph-view-model";
import { transitionRequestedReload } from "./graph-view-transitions";

function assertNeverCreateResult(value: never): never {
	throw new Error(`Unexpected create branch result: ${JSON.stringify(value)}`);
}

function assertNeverDeleteResult(value: never): never {
	throw new Error(`Unexpected delete branch result: ${JSON.stringify(value)}`);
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
		return null;
	}
	if (model.data === null && (model.phase === "loading" || model.reloading)) {
		return {
			model: {
				...model,
				pendingReload: true,
				lastSeenCompletedOperationRevision: completedRevision,
			},
			action: null,
		};
	}
	const next = transitionRequestedReload(model);
	return {
		model: {
			...next.model,
			lastSeenCompletedOperationRevision: completedRevision,
		},
		action: next.action,
	};
}

export function reloadOnFailedCreateBranch(
	model: GraphViewModel,
	error: CommandError,
) {
	const next = transitionRequestedReload(model);
	return {
		model: {
			...next.model,
			branchError: { action: "Create branch", error, note: null },
		},
		action: next.action,
	};
}

export function openCommitMenuTransition(
	operations: OperationStateValue,
	repositoryId: string,
	args: {
		readonly commitHash: string;
		readonly commitSubject: string;
		readonly x: number;
		readonly y: number;
	},
) {
	const target = BranchContextMenuTarget.Commit({
		commitHash: args.commitHash,
		commitSubject: args.commitSubject,
	});
	return {
		patch: {
			contextMenu: { target, x: args.x, y: args.y },
			stashContextMenu: null,
			openOverflowRowId: null,
			hoverOverflowRowId: null,
			suppressedHoverOverflowRowId: null,
			lastContextMenuOpener: BranchContextMenuOpener.Commit({
				commitHash: args.commitHash,
			}),
		},
		cmd: focusBranchContextMenuCommand(operations, repositoryId, target),
	};
}

export function openBranchMenuTransition(
	operations: OperationStateValue,
	repositoryId: string,
	args: {
		readonly branchName: string;
		readonly isCurrentHead: boolean;
		readonly isLossyName: boolean;
		readonly commitHash: string;
		readonly commitSubject: string;
		readonly x: number;
		readonly y: number;
	},
) {
	const target = BranchContextMenuTarget.LocalBranch({
		branchName: args.branchName,
		isCurrentHead: args.isCurrentHead,
		isLossyName: args.isLossyName,
		commitHash: args.commitHash,
		commitSubject: args.commitSubject,
	});
	return {
		patch: {
			contextMenu: { target, x: args.x, y: args.y },
			stashContextMenu: null,
			openOverflowRowId: null,
			hoverOverflowRowId: null,
			suppressedHoverOverflowRowId: null,
			lastContextMenuOpener: BranchContextMenuOpener.LocalBranch({
				branchName: args.branchName,
				isLossyName: args.isLossyName,
				commitHash: args.commitHash,
			}),
		},
		cmd: focusBranchContextMenuCommand(operations, repositoryId, target),
	};
}

export function requestCreateBranchPatch(
	model: GraphViewModel,
	operations: OperationStateValue,
	repositoryId: string,
	args: { readonly commitHash: string; readonly commitSubject: string },
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return { contextMenu: null };
	}
	return {
		contextMenu: null,
		branchError: null,
		branchDialogRevision: model.branchDialogRevision + 1,
		branchDialog: BranchDialogState.CreateBranch({
			commitHash: args.commitHash,
			commitSubject: args.commitSubject,
			initialName: "",
			initialError: null,
		}),
	};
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

function resolveEscapeMessage(model: GraphViewModel): GraphViewMessage | null {
	if (
		model.branchDialog !== null ||
		model.dropStashDialog !== null ||
		model.workingCopyDialogOpen ||
		model.conflictViewOpen
	) {
		return null;
	}
	if (model.contextMenu !== null) {
		return GraphViewMessage.ClosedContextMenu();
	}
	if (model.stashContextMenu !== null) {
		return GraphViewMessage.ClosedStashContextMenu();
	}
	if (model.openOverflowRowId !== null || model.hoverOverflowRowId !== null) {
		return GraphViewMessage.ClosedOverflow();
	}
	if (model.selectedRowId !== null) {
		return GraphViewMessage.ClearedSelection();
	}
	return null;
}

export function graphSubscriptions(model: GraphViewModel) {
	const escapeMessage = resolveEscapeMessage(model);
	return [
		Subscription.make("repositoryChanges", repositoryChangesStream),
		escapeMessage !== null &&
			HtmlSubscription.shortcuts([{ key: "Escape", message: escapeMessage }]),
	];
}

function extractCreateBranchSubject(dialog: BranchDialogState | null): string {
	if (dialog === null) {
		return "";
	}
	return BranchDialogState.match(dialog, {
		CreateBranch: ({ commitSubject }) => commitSubject,
		DeleteBranch: () => "",
		CheckoutBlocked: () => "",
	});
}

export function planConfirmedCreateBranch(
	repositoryId: string,
	operations: OperationStateValue,
	dialog: BranchDialogState | null,
	args: { readonly branchName: string; readonly commitHash: string },
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return null;
	}
	return CreateBranch.make({
		repositoryId,
		branchName: args.branchName,
		commitHash: args.commitHash,
		commitSubject: extractCreateBranchSubject(dialog),
	});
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

export function applyCreateBranchResult(
	model: GraphViewModel,
	args: {
		readonly result: CreateBranchResult;
		readonly commitHash: string;
		readonly commitSubject: string;
	},
) {
	const { result, commitHash, commitSubject } = args;
	switch (result.kind) {
		case "created": {
			return transitionRequestedReload(model);
		}
		case "invalidName":
		case "alreadyExists": {
			return {
				model: {
					...model,
					branchDialog: BranchDialogState.CreateBranch({
						commitHash,
						commitSubject,
						initialName: result.branch,
						initialError: result.reason,
					}),
					branchDialogRevision: model.branchDialogRevision + 1,
				},
				action: null,
			};
		}
		default: {
			return assertNeverCreateResult(result);
		}
	}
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
