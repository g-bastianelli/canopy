import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
	CheckoutBlockedDialog,
	CreateBranchDialog,
	DeleteBranchDialog,
	DeleteRemoteBranchDialog,
	renderBranchContextMenu,
} from "../branches";
import { type OperationGate, renderCommandErrorNotice } from "../components";
import { DropStashDialog, renderStashContextMenu } from "../working-copy";
import { BranchDialogState } from "./graph-branch-state";
import {
	branchContextMenuHistory,
	renderInteractiveRebaseDialogOverlay,
	renderOperationDialog,
	renderRebaseDialog,
} from "./graph-operation-overlays";
import { renderAbortStashApplyDialog } from "./graph-stash-apply-view";
import { GraphViewMessage, type GraphViewModel } from "./graph-view-model";

function renderBranchDialog(
	h: Html.H<GraphViewMessage>,
	repositoryId: string,
	branchDialog: BranchDialogState | null,
	revision: number,
) {
	if (branchDialog === null) {
		return View.text("");
	}
	const key = `branch-dialog-${revision}`;
	return BranchDialogState.match(branchDialog, {
		CreateBranch: ({ commitHash, commitSubject, initialName, initialError }) =>
			CreateBranchDialog(h, {
				key,
				props: {
					repositoryId,
					commitHash,
					commitSubject,
					initialName,
					initialError,
				},
				onEmit: {
					Confirmed: ({ branchName, commitHash: targetHash }) =>
						GraphViewMessage.ConfirmedCreateBranch({
							branchName,
							commitHash: targetHash,
						}),
					Closed: () => GraphViewMessage.ClosedBranchDialog(),
				},
			}),
		DeleteBranch: ({ branchName, initialPlan, confirmationChanged }) =>
			DeleteBranchDialog(h, {
				key,
				props: {
					repositoryId,
					branchName,
					initialPlan,
					confirmationChanged,
				},
				onEmit: {
					Confirmed: ({
						branchName: targetBranch,
						expectedTipHash,
						expectedUnreachableCommitCount,
					}) =>
						GraphViewMessage.ConfirmedDeleteBranch({
							branchName: targetBranch,
							expectedTipHash,
							expectedUnreachableCommitCount,
						}),
					ConfirmedDeleteWorktree: ({ branchName: targetBranch, offer }) =>
						GraphViewMessage.ConfirmedDeleteWorktree({
							branchName: targetBranch,
							offer,
						}),
					RequestedOpenWorktree: ({ worktree }) =>
						GraphViewMessage.RequestedOpenWorktreeFromDialog({ worktree }),
					Closed: () => GraphViewMessage.ClosedBranchDialog(),
				},
			}),
		DeleteRemoteBranch: ({
			remote,
			branch,
			initialPlan,
			confirmationChanged,
		}) =>
			DeleteRemoteBranchDialog(h, {
				key,
				props: {
					repositoryId,
					remote,
					branch,
					initialPlan,
					confirmationChanged,
				},
				onEmit: {
					Confirmed: ({
						remote: targetRemote,
						branch: targetBranch,
						expectedRemoteBranch,
						expectedTipHash,
						expectedUnreachableCommitCount,
					}) =>
						GraphViewMessage.ConfirmedDeleteRemoteBranch({
							remote: targetRemote,
							branch: targetBranch,
							expectedRemoteBranch,
							expectedTipHash,
							expectedUnreachableCommitCount,
						}),
					Closed: () => GraphViewMessage.ClosedBranchDialog(),
				},
			}),
		CheckoutBlocked: ({ target, error }) =>
			CheckoutBlockedDialog(h, {
				key,
				props: {
					repositoryId,
					target,
					error,
				},
				onEmit: {
					ConfirmedStashAndSwitch: ({ target: confirmedTarget }) =>
						GraphViewMessage.ConfirmedStashAndSwitch({
							target: confirmedTarget,
						}),
					Closed: () => GraphViewMessage.ClosedBranchDialog(),
				},
			}),
	});
}

function renderDropStashDialog(
	h: Html.H<GraphViewMessage>,
	repositoryId: string,
	model: GraphViewModel,
) {
	if (model.dropStashDialog === null) {
		return View.text("");
	}
	return DropStashDialog(h, {
		key: `drop-stash-dialog-${model.dropStashDialogRevision}`,
		props: {
			repositoryId,
			stashHash: model.dropStashDialog.stashHash,
			stashSelector: model.dropStashDialog.stashSelector,
			stashMessage: model.dropStashDialog.stashMessage,
		},
		onEmit: {
			Confirmed: ({ stashHash, stashSelector, stashMessage }) =>
				GraphViewMessage.ConfirmedDropStash({
					stashHash,
					stashSelector,
					stashMessage,
				}),
			Closed: () => GraphViewMessage.ClosedDropStashDialog(),
		},
	});
}

export function renderGraphErrorBanners(
	h: Html.H<GraphViewMessage>,
	model: GraphViewModel,
) {
	const branchBanner =
		model.branchError !== null
			? renderCommandErrorNotice(h, {
					action: model.branchError.action,
					error: model.branchError.error,
					...(model.branchError.note !== null
						? { note: model.branchError.note }
						: {}),
					onDismiss: GraphViewMessage.DismissedBranchError(),
				})
			: View.text("");
	const stashBanner =
		model.stashError !== null
			? renderCommandErrorNotice(h, {
					action: model.stashError.action,
					error: model.stashError.error,
					onDismiss: GraphViewMessage.DismissedStashError(),
				})
			: View.text("");
	const pullRequestBanner =
		model.pullRequestError !== null
			? renderCommandErrorNotice(h, {
					action: "Open pull request",
					error: model.pullRequestError,
					onDismiss: GraphViewMessage.DismissedPullRequestError(),
				})
			: View.text("");
	return [branchBanner, stashBanner, pullRequestBanner];
}

export function renderGraphOverlays(
	h: Html.H<GraphViewMessage>,
	repositoryId: string,
	model: GraphViewModel,
	gate: OperationGate,
) {
	return [
		model.contextMenu !== null
			? renderBranchContextMenu(
					h,
					model.contextMenu,
					gate,
					{
						onClose: GraphViewMessage.ClosedContextMenu(),
						onNavigate: (target) =>
							GraphViewMessage.NavigatedContextMenu({ target }),
						onCheckoutLocalBranch: (branchName, isLossyName) =>
							GraphViewMessage.RequestedCheckoutLocalBranch({
								branchName,
								isLossyName,
							}),
						onOpenWorktree: (worktree) =>
							GraphViewMessage.ClickedWorktree({ worktree }),
						onCheckoutRemoteBranch: (
							remote,
							branch,
							isLossyName,
							hasLocalBranch,
						) =>
							GraphViewMessage.RequestedCheckoutRemoteBranch({
								remote,
								branch,
								isLossyName,
								hasLocalBranch,
							}),
						onCreateBranch: (commitHash, commitSubject) =>
							GraphViewMessage.RequestedCreateBranch({
								commitHash,
								commitSubject,
							}),
						onDeleteLocalBranch: (branchName, isLossyName) =>
							GraphViewMessage.RequestedDeleteBranch({
								branchName,
								isLossyName,
							}),
						onDeleteRemoteBranch: (remote, branch, isLossyName) =>
							GraphViewMessage.RequestedDeleteRemoteBranch({
								remote,
								branch,
								isLossyName,
							}),
						onMerge: (
							branchRef,
							displayName,
							commitHash,
							expectedHeadRef,
							expectedHeadOid,
						) =>
							GraphViewMessage.RequestedMerge({
								branchRef,
								displayName,
								commitHash,
								expectedHeadRef,
								expectedHeadOid,
							}),
						onRebase: (
							branchRef,
							displayName,
							commitHash,
							expectedHeadRef,
							expectedHeadOid,
						) =>
							GraphViewMessage.RequestedRebase({
								branchRef,
								displayName,
								commitHash,
								expectedHeadRef,
								expectedHeadOid,
							}),
						onCherryPick: (commitHash, expectedHeadRef, expectedHeadOid) =>
							GraphViewMessage.RequestedCherryPick({
								commitHash,
								expectedHeadRef,
								expectedHeadOid,
							}),
						onInteractiveRebase: (
							baseCommit,
							baseLabel,
							expectedHeadRef,
							expectedHeadOid,
						) =>
							GraphViewMessage.RequestedInteractiveRebase({
								baseCommit,
								baseLabel,
								expectedHeadRef,
								expectedHeadOid,
							}),
					},
					branchContextMenuHistory(model, model.contextMenu.target),
				)
			: View.text(""),
		model.stashContextMenu !== null
			? renderStashContextMenu(h, model.stashContextMenu, gate, {
					onClose: GraphViewMessage.ClosedStashContextMenu(),
					onNavigate: (target) =>
						GraphViewMessage.NavigatedStashContextMenu({ target }),
					onCreateStash: GraphViewMessage.RequestedCreateStash(),
					onApplyStash: (stashHash, stashSelector, stashMessage) =>
						GraphViewMessage.RequestedApplyStash({
							stashHash,
							stashSelector,
							stashMessage,
						}),
					onPopStash: (stashHash, stashSelector, stashMessage) =>
						GraphViewMessage.RequestedPopStash({
							stashHash,
							stashSelector,
							stashMessage,
						}),
					onDropStash: (stashHash, stashSelector, stashMessage) =>
						GraphViewMessage.RequestedDropStash({
							stashHash,
							stashSelector,
							stashMessage,
						}),
				})
			: View.text(""),
		renderBranchDialog(
			h,
			repositoryId,
			model.branchDialog,
			model.branchDialogRevision,
		),
		renderDropStashDialog(h, repositoryId, model),
		renderOperationDialog(h, repositoryId, model),
		renderAbortStashApplyDialog(h, repositoryId, model),
		renderRebaseDialog(h, repositoryId, model),
		renderInteractiveRebaseDialogOverlay(h, repositoryId, model),
	];
}
