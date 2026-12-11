import type {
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
		const next = $.evolve({ contextMenu: null, branchError: null });
		return cmd !== null ? next.run(cmd) : next;
	},
	RequestedCheckoutRemoteBranch: (
		$: GraphViewUpdateCtx,
		args: { readonly remote: string; readonly branch: string },
	) => {
		const cmd = checkoutActions.planCheckoutRemoteBranch(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		const next = $.evolve({ contextMenu: null, branchError: null });
		return cmd !== null ? next.run(cmd) : next;
	},
	SucceededCheckoutBranch: ($: GraphViewUpdateCtx) =>
		applyGraphPlan($, checkoutActions.applyCheckoutSuccess($.model)),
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
