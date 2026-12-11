import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { type OperationStateValue, readOperationGate } from "../components";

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

export type BranchContextMenuFocusTarget = "checkout" | "delete" | "create";

export const BranchContextMenuTarget = UiSchema.TaggedEnum({
	Commit: {
		commitHash: Schema.String,
		commitSubject: Schema.String,
	},
	LocalBranch: {
		branchName: Schema.String,
		isCurrentHead: Schema.Boolean,
		isLossyName: Schema.Boolean,
		commitHash: Schema.String,
		commitSubject: Schema.String,
	},
	RemoteBranch: {
		remote: Schema.String,
		branch: Schema.String,
		displayName: Schema.String,
		hasLocalBranch: Schema.Boolean,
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

function assertNeverFocusTarget(value: never): never {
	throw new Error(`Unexpected focus target: ${JSON.stringify(value)}`);
}

export function focusBranchContextMenuItemCommand(
	target: BranchContextMenuFocusTarget,
) {
	switch (target) {
		case "checkout": {
			return HtmlCommand.Focus.make({
				ref: branchContextMenuCheckoutItemRef,
			}).pipe(Command.asNoop);
		}
		case "delete": {
			return HtmlCommand.Focus.make({
				ref: branchContextMenuDeleteItemRef,
			}).pipe(Command.asNoop);
		}
		case "create": {
			return HtmlCommand.Focus.make({
				ref: branchContextMenuCreateItemRef,
			}).pipe(Command.asNoop);
		}
		default: {
			return assertNeverFocusTarget(target);
		}
	}
}
