import {
	BranchContextMenuTarget,
	focusBranchContextMenuCommand,
	formatCheckoutTargetLabel,
} from "../branches";
import { type OperationStateValue, readOperationGate } from "../components";
import type {
	CheckoutTarget,
	CommandError,
	StashAndSwitchResult,
} from "../ipc/bindings";
import {
	BranchContextMenuOpener,
	BranchDialogState,
} from "./graph-branch-state";
import { CheckoutBranch, StashAndSwitch } from "./graph-checkout-commands";
import type { GraphViewModel } from "./graph-view-model";
import { transitionRequestedReload } from "./graph-view-transitions";

function assertNeverStashAndSwitchResult(value: never): never {
	throw new Error(
		`Unexpected stash-and-switch result: ${JSON.stringify(value)}`,
	);
}

export function openRemoteBranchMenuTransition(
	operations: OperationStateValue,
	repositoryId: string,
	args: {
		readonly remote: string;
		readonly branch: string;
		readonly displayName: string;
		readonly commitHash: string;
		readonly commitSubject: string;
		readonly x: number;
		readonly y: number;
	},
) {
	const target = BranchContextMenuTarget.RemoteBranch({
		remote: args.remote,
		branch: args.branch,
		displayName: args.displayName,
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
			lastContextMenuOpener: BranchContextMenuOpener.RemoteBranch({
				remote: args.remote,
				branch: args.branch,
				commitHash: args.commitHash,
			}),
		},
		cmd: focusBranchContextMenuCommand(operations, repositoryId, target),
	};
}

export function planCheckoutLocalBranch(
	repositoryId: string,
	operations: OperationStateValue,
	args: { readonly branchName: string; readonly isLossyName: boolean },
) {
	if (readOperationGate(operations, repositoryId).busy || args.isLossyName) {
		return null;
	}
	return CheckoutBranch.make({
		repositoryId,
		target: { kind: "local", branch: args.branchName },
	});
}

export function planCheckoutRemoteBranch(
	repositoryId: string,
	operations: OperationStateValue,
	args: { readonly remote: string; readonly branch: string },
) {
	if (
		readOperationGate(operations, repositoryId).busy ||
		args.remote.includes("\uFFFD") ||
		args.branch.includes("\uFFFD")
	) {
		return null;
	}
	return CheckoutBranch.make({
		repositoryId,
		target: { kind: "remote", remote: args.remote, branch: args.branch },
	});
}

export function planConfirmedStashAndSwitch(
	repositoryId: string,
	operations: OperationStateValue,
	target: CheckoutTarget,
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return null;
	}
	return StashAndSwitch.make({ repositoryId, target });
}

export function applyCheckoutSuccess(model: GraphViewModel) {
	return transitionRequestedReload(model);
}

export function applyCheckoutFailure(
	model: GraphViewModel,
	args: { readonly target: CheckoutTarget; readonly error: CommandError },
) {
	if (args.error.failureClass.kind === "CheckoutBlockedByLocalChanges") {
		return {
			model: {
				...model,
				branchDialog: BranchDialogState.CheckoutBlocked({
					target: args.target,
					error: args.error,
				}),
				branchDialogRevision: model.branchDialogRevision + 1,
				branchError: null,
			},
			action: null,
		};
	}
	const next = transitionRequestedReload(model);
	return {
		model: {
			...next.model,
			branchError: {
				action: `Checkout ${formatCheckoutTargetLabel(args.target)}`,
				error: args.error,
				note: null,
			},
		},
		action: next.action,
	};
}

export function applyStashAndSwitchResult(
	model: GraphViewModel,
	args: {
		readonly target: CheckoutTarget;
		readonly result: StashAndSwitchResult;
	},
) {
	switch (args.result.kind) {
		case "switched": {
			return transitionRequestedReload(model);
		}
		case "switchFailedAfterStash": {
			const next = transitionRequestedReload(model);
			const shortHash = args.result.stash.hash.slice(0, 7);
			return {
				model: {
					...next.model,
					branchError: {
						action: `Stash and switch to ${formatCheckoutTargetLabel(args.target)}`,
						error: args.result.error,
						note: `Your uncommitted changes are saved in the new stash "${args.result.stash.message}" (${shortHash}), which stays in the graph.`,
					},
				},
				action: next.action,
			};
		}
		default: {
			return assertNeverStashAndSwitchResult(args.result);
		}
	}
}

export function applyStashAndSwitchFailure(
	model: GraphViewModel,
	args: { readonly target: CheckoutTarget; readonly error: CommandError },
) {
	const next = transitionRequestedReload(model);
	return {
		model: {
			...next.model,
			branchError: {
				action: `Stash and switch to ${formatCheckoutTargetLabel(args.target)}`,
				error: args.error,
				note: null,
			},
		},
		action: next.action,
	};
}
