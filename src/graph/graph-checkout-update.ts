import type {
	CheckoutBranchResult,
	CheckoutTarget,
	CommandError,
	StashAndSwitchResult,
} from "../ipc/bindings";
import * as checkoutActions from "./graph-checkout-actions";
import { applyGraphPlan } from "./graph-commands";
import type { GraphViewUpdateCtx } from "./graph-view-model";

export const checkoutUpdateHandlers = {
	OpenedRemoteBranchMenu: (
		$: GraphViewUpdateCtx,
		args: {
			readonly remote: string;
			readonly branch: string;
			readonly displayName: string;
			readonly hasLocalBranch: boolean;
			readonly isDefault: boolean;
			readonly isLossyName: boolean;
			readonly commitHash: string;
			readonly commitSubject: string;
			readonly x: number;
			readonly y: number;
		},
	) => {
		const next = checkoutActions.openRemoteBranchMenuTransition(
			$.reads.operations,
			$.props.repositoryId,
			args,
		);
		return $.evolve(next.patch).run(next.cmd);
	},
	RequestedCheckoutLocalBranch: (
		$: GraphViewUpdateCtx,
		args: { readonly branchName: string; readonly isLossyName: boolean },
	) => {
		const cmd = checkoutActions.planCheckoutLocalBranch(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		if (cmd === null) {
			return $.evolve({ contextMenu: null });
		}
		return $.evolve({
			contextMenu: null,
			branchError: null,
			openOverflowRowId: null,
			hoverOverflowRowId: null,
			suppressedHoverOverflowRowId: null,
		}).run(cmd);
	},
	RequestedCheckoutRemoteBranch: (
		$: GraphViewUpdateCtx,
		args: {
			readonly remote: string;
			readonly branch: string;
			readonly isLossyName: boolean;
			readonly hasLocalBranch: boolean;
		},
	) => {
		const cmd = checkoutActions.planCheckoutRemoteBranch(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		if (cmd === null) {
			return $.evolve({ contextMenu: null });
		}
		return $.evolve({
			contextMenu: null,
			branchError: null,
			openOverflowRowId: null,
			hoverOverflowRowId: null,
			suppressedHoverOverflowRowId: null,
		}).run(cmd);
	},
	SucceededCheckoutBranch: (
		$: GraphViewUpdateCtx,
		args: {
			readonly target: CheckoutTarget;
			readonly result: CheckoutBranchResult;
		},
	) => applyGraphPlan($, checkoutActions.applyCheckoutSuccess($.model, args)),
	FailedCheckoutBranch: (
		$: GraphViewUpdateCtx,
		args: { readonly target: CheckoutTarget; readonly error: CommandError },
	) => applyGraphPlan($, checkoutActions.applyCheckoutFailure($.model, args)),
	ConfirmedStashAndSwitch: (
		$: GraphViewUpdateCtx,
		{ target }: { readonly target: CheckoutTarget },
	) => {
		const cmd = checkoutActions.planConfirmedStashAndSwitch(
			$.props.repositoryId,
			$.reads.operations,
			target,
		);
		return cmd === null
			? $.model
			: $.evolve({ branchDialog: null, branchError: null }).run(cmd);
	},
	SucceededStashAndSwitch: (
		$: GraphViewUpdateCtx,
		args: {
			readonly target: CheckoutTarget;
			readonly result: StashAndSwitchResult;
		},
	) =>
		applyGraphPlan($, checkoutActions.applyStashAndSwitchResult($.model, args)),
	FailedStashAndSwitch: (
		$: GraphViewUpdateCtx,
		args: { readonly target: CheckoutTarget; readonly error: CommandError },
	) =>
		applyGraphPlan(
			$,
			checkoutActions.applyStashAndSwitchFailure($.model, args),
		),
};
