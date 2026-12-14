import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
	type BranchContextMenuHistoryContext,
	BranchContextMenuTarget,
} from "../branches";
import {
	AbortOperationDialog,
	formatOperationNoun,
	InteractiveRebaseDialog,
	isActiveRepositoryOperation,
	RebaseConfirmDialog,
	SkipOperationDialog,
} from "../history";
import type { GraphCommit } from "../ipc/bindings";
import { OperationDialogState } from "./graph-operation-state";
import { GraphViewMessage, type GraphViewModel } from "./graph-view-model";

export function renderOperationDialog(
	h: Html.H<GraphViewMessage>,
	repositoryId: string,
	model: GraphViewModel,
) {
	if (model.operationDialog === null) {
		return View.text("");
	}
	const key = `operation-dialog-${model.operationDialogRevision}`;
	return OperationDialogState.match(model.operationDialog, {
		Abort: ({ operation, operationIdentity }) =>
			AbortOperationDialog(h, {
				key,
				props: {
					repositoryId,
					operation,
					operationIdentity,
					pending: model.pendingOperationAction === "abort",
				},
				onEmit: {
					Confirmed: ({ operation: confirmedOp, operationIdentity: id }) =>
						GraphViewMessage.ConfirmedOperationDialog({
							dialog: OperationDialogState.Abort({
								operation: confirmedOp,
								operationIdentity: id,
							}),
						}),
					Closed: () => GraphViewMessage.ClosedOperationDialog(),
				},
			}),
		Skip: ({ operation, operationIdentity }) =>
			SkipOperationDialog(h, {
				key,
				props: {
					repositoryId,
					operation,
					operationIdentity,
					pending: model.pendingOperationAction === "skip",
				},
				onEmit: {
					Confirmed: ({ operation: confirmedOp, operationIdentity: id }) =>
						GraphViewMessage.ConfirmedOperationDialog({
							dialog: OperationDialogState.Skip({
								operation: confirmedOp,
								operationIdentity: id,
							}),
						}),
					Closed: () => GraphViewMessage.ClosedOperationDialog(),
				},
			}),
		ContinueEmptyRebase: ({ operationIdentity }) =>
			SkipOperationDialog(h, {
				key,
				props: {
					repositoryId,
					operation: "rebase",
					operationIdentity,
					confirmContinueEmpty: true,
					pending: model.pendingOperationAction === "continue",
				},
				onEmit: {
					Confirmed: ({ operationIdentity: id }) =>
						GraphViewMessage.ConfirmedOperationDialog({
							dialog: OperationDialogState.ContinueEmptyRebase({
								operation: "rebase",
								operationIdentity: id,
							}),
						}),
					Closed: () => GraphViewMessage.ClosedOperationDialog(),
				},
			}),
	});
}

export function renderRebaseDialog(
	h: Html.H<GraphViewMessage>,
	repositoryId: string,
	model: GraphViewModel,
) {
	if (model.rebaseDialog === null) {
		return View.text("");
	}
	return RebaseConfirmDialog(h, {
		key: `rebase-dialog-${model.rebaseDialogRevision}`,
		props: { repositoryId, plan: model.rebaseDialog },
		onEmit: {
			Confirmed: (args) => GraphViewMessage.ConfirmedRebase(args),
			Closed: () => GraphViewMessage.ClosedRebaseDialog(),
		},
	});
}

export function renderInteractiveRebaseDialogOverlay(
	h: Html.H<GraphViewMessage>,
	repositoryId: string,
	model: GraphViewModel,
) {
	if (model.interactiveRebaseDialog === null) {
		return View.text("");
	}
	return InteractiveRebaseDialog(h, {
		key: `interactive-rebase-dialog-${model.interactiveRebaseDialogRevision}`,
		props: {
			repositoryId,
			plan: model.interactiveRebaseDialog,
			submitting: model.interactiveRebaseSubmitting,
			submitError: model.interactiveRebaseError,
		},
		onEmit: {
			Confirmed: (args) => GraphViewMessage.ConfirmedInteractiveRebase(args),
			DismissedError: () => GraphViewMessage.DismissedInteractiveRebaseError(),
			Closed: () => GraphViewMessage.ClosedInteractiveRebaseDialog(),
		},
	});
}

function isStrictAncestorOfHead(
	commits: ReadonlyArray<GraphCommit>,
	headCommit: string | null,
	targetHash: string,
): boolean {
	if (headCommit === null || headCommit === targetHash) {
		return false;
	}
	const parentsByHash = new Map<string, ReadonlyArray<string>>();
	for (const commit of commits) {
		parentsByHash.set(commit.hash, commit.parents);
	}
	const visited = new Set<string>([headCommit]);
	const stack: Array<string> = [headCommit];
	while (stack.length > 0) {
		const current = stack.pop();
		if (current === undefined) {
			break;
		}
		const parents = parentsByHash.get(current);
		if (parents === undefined) {
			continue;
		}
		for (const parent of parents) {
			if (parent === targetHash) {
				return true;
			}
			if (!visited.has(parent)) {
				visited.add(parent);
				stack.push(parent);
			}
		}
	}
	return false;
}

export function branchContextMenuHistory(
	model: GraphViewModel,
	target: BranchContextMenuTarget,
): BranchContextMenuHistoryContext {
	const data = model.data;
	const head = data?.head;
	const headCommit =
		head === undefined || head.kind === "unborn" ? null : head.commit;
	const operation = data?.workingCopy.operation ?? "none";
	const targetHash = BranchContextMenuTarget.match(target, {
		Commit: ({ commitHash }) => commitHash,
		LocalBranch: ({ commitHash }) => commitHash,
		RemoteBranch: ({ commitHash }) => commitHash,
	});
	const targetIsMergeCommit = BranchContextMenuTarget.match(target, {
		Commit: ({ commitHash }) =>
			(data?.commits.find((commit) => commit.hash === commitHash)?.parents
				.length ?? 0) > 1,
		LocalBranch: () => false,
		RemoteBranch: () => false,
	});
	return {
		currentBranch:
			head?.kind === "branch" && !head.isLossyName ? head.name : null,
		currentBranchRef:
			head?.kind === "branch" && !head.isLossyName ? head.refName : null,
		headCommit,
		headIsLossyBranch: head?.kind === "branch" && head.isLossyName,
		operationInProgress: isActiveRepositoryOperation(operation)
			? formatOperationNoun(operation)
			: null,
		targetIsMergeCommit,
		targetIsHeadAncestor:
			data !== null &&
			isStrictAncestorOfHead(data.commits, headCommit, targetHash),
	};
}
