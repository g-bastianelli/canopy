import type {
	CommandError,
	CreateBranchResult,
	DeleteLocalBranchResult,
	DeleteRemoteBranchResult,
	DeleteWorktreeAndBranchResult,
	WorktreeDeleteOffer,
} from "../ipc/bindings";
import type { WorktreeActivation } from "../worktrees";
import * as branchActions from "./graph-branch-actions";
import * as branchDeleteActions from "./graph-branch-delete-actions";
import { applyGraphPlan } from "./graph-commands";
import { GraphViewEvents, type GraphViewUpdateCtx } from "./graph-view-model";

export const branchUpdateHandlers = {
	RequestedCreateBranch: (
		$: GraphViewUpdateCtx,
		args: { readonly commitHash: string; readonly commitSubject: string },
	) =>
		$.evolve(
			branchActions.requestCreateBranchPatch(
				$.model,
				$.reads.operations,
				$.props.repositoryId,
				args,
			),
		),
	RequestedDeleteBranch: (
		$: GraphViewUpdateCtx,
		args: { readonly branchName: string; readonly isLossyName: boolean },
	) =>
		$.evolve(
			branchDeleteActions.requestDeleteBranchPatch(
				$.model,
				$.reads.operations,
				$.props.repositoryId,
				args,
			),
		),
	RequestedDeleteRemoteBranch: (
		$: GraphViewUpdateCtx,
		args: {
			readonly remote: string;
			readonly branch: string;
			readonly isLossyName: boolean;
		},
	) =>
		$.evolve(
			branchDeleteActions.requestDeleteRemoteBranchPatch(
				$.model,
				$.reads.operations,
				$.props.repositoryId,
				args,
			),
		),
	ClosedBranchDialog: ($: GraphViewUpdateCtx) =>
		$.evolve({ branchDialog: null }),
	ConfirmedCreateBranch: (
		$: GraphViewUpdateCtx,
		args: { readonly branchName: string; readonly commitHash: string },
	) => {
		const cmd = branchActions.planConfirmedCreateBranch(
			$.props.repositoryId,
			$.reads.operations,
			$.model.branchDialog,
			args,
		);
		return cmd === null
			? $.model
			: $.evolve({ branchDialog: null, branchError: null }).run(cmd);
	},
	SucceededCreateBranch: (
		$: GraphViewUpdateCtx,
		args: {
			readonly result: CreateBranchResult;
			readonly commitHash: string;
			readonly commitSubject: string;
		},
	) => applyGraphPlan($, branchActions.applyCreateBranchResult($.model, args)),
	FailedCreateBranch: (
		$: GraphViewUpdateCtx,
		{ error }: { readonly error: CommandError },
	) =>
		applyGraphPlan($, branchActions.reloadOnFailedCreateBranch($.model, error)),
	ConfirmedDeleteBranch: (
		$: GraphViewUpdateCtx,
		args: {
			readonly branchName: string;
			readonly expectedTipHash: string;
			readonly expectedUnreachableCommitCount: number;
		},
	) => {
		const cmd = branchDeleteActions.planConfirmedDeleteBranch(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		return cmd === null
			? $.model
			: $.evolve({ branchDialog: null, branchError: null }).run(cmd);
	},
	SucceededDeleteBranch: (
		$: GraphViewUpdateCtx,
		{ result }: { readonly result: DeleteLocalBranchResult },
	) =>
		applyGraphPlan(
			$,
			branchDeleteActions.applyDeleteLocalBranchResult($.model, result),
		),
	FailedDeleteBranch: (
		$: GraphViewUpdateCtx,
		{ error }: { readonly error: CommandError },
	) =>
		$.evolve({ branchError: { action: "Delete branch", error, note: null } }),
	ConfirmedDeleteWorktree: (
		$: GraphViewUpdateCtx,
		args: {
			readonly branchName: string;
			readonly offer: WorktreeDeleteOffer;
		},
	) => {
		const cmd = branchDeleteActions.planConfirmedDeleteWorktree(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		return cmd === null
			? $.model
			: $.evolve({ branchDialog: null, branchError: null }).run(cmd);
	},
	SucceededDeleteWorktree: (
		$: GraphViewUpdateCtx,
		{ result }: { readonly result: DeleteWorktreeAndBranchResult },
	) =>
		applyGraphPlan(
			$,
			branchDeleteActions.applyDeleteWorktreeAndBranchResult($.model, result),
		),
	FailedDeleteWorktree: (
		$: GraphViewUpdateCtx,
		{ error }: { readonly error: CommandError },
	) =>
		applyGraphPlan(
			$,
			branchDeleteActions.reloadOnFailedDeleteWorktree($.model, error),
		),
	ConfirmedDeleteRemoteBranch: (
		$: GraphViewUpdateCtx,
		args: {
			readonly remote: string;
			readonly branch: string;
			readonly expectedRemoteBranch: string;
			readonly expectedTipHash: string;
			readonly expectedUnreachableCommitCount: number;
		},
	) => {
		const cmd = branchDeleteActions.planConfirmedDeleteRemoteBranch(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		return cmd === null
			? $.model
			: $.evolve({ branchDialog: null, branchError: null }).run(cmd);
	},
	SucceededDeleteRemoteBranch: (
		$: GraphViewUpdateCtx,
		{ result }: { readonly result: DeleteRemoteBranchResult },
	) =>
		applyGraphPlan(
			$,
			branchDeleteActions.applyDeleteRemoteBranchResult($.model, result),
		),
	FailedDeleteRemoteBranch: (
		$: GraphViewUpdateCtx,
		{ error }: { readonly error: CommandError },
	) =>
		$.evolve({
			branchError: { action: "Delete remote branch", error, note: null },
		}),
	RequestedOpenWorktreeFromDialog: (
		$: GraphViewUpdateCtx,
		{ worktree }: { readonly worktree: WorktreeActivation },
	) =>
		$.evolve({ branchDialog: null }).emit(
			GraphViewEvents.WorktreeActivated({
				repositoryId: $.props.repositoryId,
				worktree,
			}),
		),
	DismissedBranchError: ($: GraphViewUpdateCtx) =>
		$.evolve({ branchError: null }),
};
