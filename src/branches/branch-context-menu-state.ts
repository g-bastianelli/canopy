import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { type OperationStateValue, readOperationGate } from "../components";
import { WorktreeActivation } from "../worktrees";

export const branchContextMenuRef = Html.ref("BranchContextMenu", "div");
export const branchContextMenuCheckoutItemRef = Html.ref(
	"BranchContextMenuCheckoutItem",
	"button",
);
export const branchContextMenuDeleteItemRef = Html.ref(
	"BranchContextMenuDeleteItem",
	"button",
);
export const branchContextMenuCreateItemRef = Html.ref(
	"BranchContextMenuCreateItem",
	"button",
);

export const branchContextMenuMergeItemRef = Html.ref(
	"BranchContextMenuMergeItem",
	"button",
);
export const branchContextMenuRebaseItemRef = Html.ref(
	"BranchContextMenuRebaseItem",
	"button",
);
export const branchContextMenuCherryPickItemRef = Html.ref(
	"BranchContextMenuCherryPickItem",
	"button",
);
export const branchContextMenuInteractiveRebaseItemRef = Html.ref(
	"BranchContextMenuInteractiveRebaseItem",
	"button",
);

export function branchContextMenuDeleteRemoteItemRef(index: number) {
	return Html.ref(`BranchContextMenuDeleteRemoteItem:${index}`, "button");
}

export const BranchContextMenuFocusTarget = UiSchema.TaggedEnum({
	Checkout: {},
	Create: {},
	DeleteLocal: {},
	DeleteRemote: { index: Schema.Finite },
	Merge: {},
	Rebase: {},
	InteractiveRebase: {},
	CherryPick: {},
});
export type BranchContextMenuFocusTarget =
	typeof BranchContextMenuFocusTarget.Type;

export const RemoteBranchMenuEntry = Schema.Struct({
	remote: Schema.String,
	branch: Schema.String,
	displayName: Schema.String,
	isDefault: Schema.Boolean,
	isLossyName: Schema.Boolean,
});
export type RemoteBranchMenuEntry = typeof RemoteBranchMenuEntry.Type;

export const BranchContextMenuTarget = UiSchema.TaggedEnum({
	Commit: {
		commitHash: Schema.String,
		commitSubject: Schema.String,
	},
	LocalBranch: {
		branchName: Schema.String,
		isCurrentHead: Schema.Boolean,
		isLossyName: Schema.Boolean,
		remoteBranches: Schema.Array(RemoteBranchMenuEntry),
		worktree: Schema.optionalKey(WorktreeActivation),
		commitHash: Schema.String,
		commitSubject: Schema.String,
	},
	RemoteBranch: {
		remote: Schema.String,
		branch: Schema.String,
		displayName: Schema.String,
		hasLocalBranch: Schema.Boolean,
		isDefault: Schema.Boolean,
		isLossyName: Schema.Boolean,
		commitHash: Schema.String,
		commitSubject: Schema.String,
	},
});
export type BranchContextMenuTarget = typeof BranchContextMenuTarget.Type;

export const BranchContextMenuState = Schema.Struct({
	target: BranchContextMenuTarget,
	x: Schema.Finite,
	y: Schema.Finite,
});
export type BranchContextMenuState = typeof BranchContextMenuState.Type;

export interface BranchContextMenuHandlers<Msg> {
	readonly onClose: Msg;
	readonly onNavigate: (target: BranchContextMenuFocusTarget) => Msg;
	readonly onCheckoutLocalBranch: (
		branchName: string,
		isLossyName: boolean,
	) => Msg;
	readonly onOpenWorktree: (worktree: WorktreeActivation) => Msg;
	readonly onCheckoutRemoteBranch: (
		remote: string,
		branch: string,
		isLossyName: boolean,
		hasLocalBranch: boolean,
	) => Msg;
	readonly onCreateBranch: (commitHash: string, commitSubject: string) => Msg;
	readonly onDeleteLocalBranch: (
		branchName: string,
		isLossyName: boolean,
	) => Msg;
	readonly onDeleteRemoteBranch: (
		remote: string,
		branch: string,
		isLossyName: boolean,
	) => Msg;
	readonly onMerge: (
		branchRef: string,
		displayName: string,
		commitHash: string,
		expectedHeadRef: string,
		expectedHeadOid: string,
	) => Msg;
	readonly onRebase: (
		branchRef: string,
		displayName: string,
		commitHash: string,
		expectedHeadRef: string,
		expectedHeadOid: string,
	) => Msg;
	readonly onCherryPick: (
		commitHash: string,
		expectedHeadRef: string | null,
		expectedHeadOid: string,
	) => Msg;
	readonly onInteractiveRebase: (
		baseCommit: string,
		baseLabel: string,
		expectedHeadRef: string,
		expectedHeadOid: string,
	) => Msg;
}

/** Repository state the merge, rebase, interactive rebase and cherry-pick entries depend on. */
export interface BranchContextMenuHistoryContext {
	readonly currentBranch: string | null;
	readonly currentBranchRef: string | null;
	readonly headCommit: string | null;
	readonly headIsLossyBranch: boolean;
	readonly operationInProgress: string | null;
	readonly targetIsMergeCommit: boolean;
	readonly targetIsHeadAncestor: boolean;
}

export function focusBranchContextMenuCommand(
	operations: OperationStateValue,
	repositoryId: string,
	menuTarget: BranchContextMenuTarget,
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return HtmlCommand.Focus.make({ ref: branchContextMenuRef }).pipe(
			Command.asNoop,
		);
	}
	const ref = BranchContextMenuTarget.match(menuTarget, {
		Commit: () => branchContextMenuCreateItemRef,
		LocalBranch: ({ isCurrentHead, isLossyName }) => {
			if (isLossyName) {
				return branchContextMenuCreateItemRef;
			}
			return isCurrentHead
				? branchContextMenuDeleteItemRef
				: branchContextMenuCheckoutItemRef;
		},
		RemoteBranch: ({ isLossyName, hasLocalBranch }) =>
			isLossyName || hasLocalBranch
				? branchContextMenuCreateItemRef
				: branchContextMenuCheckoutItemRef,
	});
	return HtmlCommand.Focus.make({ ref }).pipe(Command.asNoop);
}

export function focusBranchContextMenuItemCommand(
	target: BranchContextMenuFocusTarget,
) {
	const ref = BranchContextMenuFocusTarget.match(target, {
		Checkout: () => branchContextMenuCheckoutItemRef,
		Create: () => branchContextMenuCreateItemRef,
		DeleteLocal: () => branchContextMenuDeleteItemRef,
		DeleteRemote: ({ index }) => branchContextMenuDeleteRemoteItemRef(index),
		Merge: () => branchContextMenuMergeItemRef,
		Rebase: () => branchContextMenuRebaseItemRef,
		InteractiveRebase: () => branchContextMenuInteractiveRebaseItemRef,
		CherryPick: () => branchContextMenuCherryPickItemRef,
	});
	return HtmlCommand.Focus.make({ ref }).pipe(Command.asNoop);
}
