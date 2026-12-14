import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
	type BranchContextMenuHistoryContext,
	BranchContextMenuTarget,
} from "../branches";
import {
	AbortOperationDialog,
	formatOperationNoun,
	isActiveRepositoryOperation,
	RebaseConfirmDialog,
	SkipOperationDialog,
} from "../history";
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

export function branchContextMenuHistory(
	model: GraphViewModel,
	target: BranchContextMenuTarget,
): BranchContextMenuHistoryContext {
	const data = model.data;
	const head = data?.head;
	const operation = data?.workingCopy.operation ?? "none";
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
		headCommit:
			head === undefined || head.kind === "unborn" ? null : head.commit,
		headIsLossyBranch: head?.kind === "branch" && head.isLossyName,
		operationInProgress: isActiveRepositoryOperation(operation)
			? formatOperationNoun(operation)
			: null,
		targetIsMergeCommit,
	};
}
