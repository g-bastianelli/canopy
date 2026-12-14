import type {
	CommandError,
	InteractiveRebaseEntry,
	InteractiveRebasePlan,
	RebasePlan,
} from "../ipc/bindings";
import * as historyActions from "./graph-history-actions";
import type { GraphViewUpdateCtx } from "./graph-view-model";

export const historyUpdateHandlers = {
	RequestedMerge: (
		$: GraphViewUpdateCtx,
		args: {
			readonly branchRef: string;
			readonly displayName: string;
			readonly commitHash: string;
			readonly expectedHeadRef: string;
			readonly expectedHeadOid: string;
		},
	) => {
		const next = historyActions.planMerge(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		return next.cmd === null
			? $.evolve(next.patch)
			: $.evolve(next.patch).run(next.cmd);
	},
	RequestedRebase: (
		$: GraphViewUpdateCtx,
		args: {
			readonly branchRef: string;
			readonly displayName: string;
			readonly commitHash: string;
			readonly expectedHeadRef: string;
			readonly expectedHeadOid: string;
		},
	) => {
		const next = historyActions.planInspectRebase(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		return next.cmd === null
			? $.evolve(next.patch)
			: $.evolve(next.patch).run(next.cmd);
	},
	SucceededInspectRebase: (
		$: GraphViewUpdateCtx,
		{ plan }: { readonly plan: RebasePlan },
	) => {
		const next = historyActions.planInspectedRebase(
			$.model,
			$.props.repositoryId,
			$.reads.operations,
			plan,
		);
		return next.cmd === null
			? $.evolve(next.patch)
			: $.evolve(next.patch).run(next.cmd);
	},
	FailedInspectRebase: (
		$: GraphViewUpdateCtx,
		{
			actionLabel,
			error,
		}: { readonly actionLabel: string; readonly error: CommandError },
	) => $.evolve({ operationError: { action: actionLabel, error } }),
	ConfirmedRebase: (
		$: GraphViewUpdateCtx,
		args: {
			readonly ontoRef: string;
			readonly onto: string;
			readonly expectedBranchRef: string;
			readonly expectedHeadOid: string;
			readonly expectedOntoOid: string;
			readonly expectedUpstreamCommitCount: number;
		},
	) => {
		const cmd = historyActions.planConfirmedRebase(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		return cmd === null
			? $.model
			: $.evolve({
					rebaseDialog: null,
					operationError: null,
					operationNotice: null,
				}).run(cmd);
	},
	ClosedRebaseDialog: ($: GraphViewUpdateCtx) =>
		$.evolve({ rebaseDialog: null }),
	RequestedInteractiveRebase: (
		$: GraphViewUpdateCtx,
		args: {
			readonly baseCommit: string;
			readonly baseLabel: string;
			readonly expectedHeadRef: string;
			readonly expectedHeadOid: string;
		},
	) => {
		const next = historyActions.planInspectInteractiveRebase(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		return next.cmd === null
			? $.evolve(next.patch)
			: $.evolve(next.patch).run(next.cmd);
	},
	SucceededInspectInteractiveRebase: (
		$: GraphViewUpdateCtx,
		{ plan }: { readonly plan: InteractiveRebasePlan },
	) =>
		$.evolve({
			interactiveRebaseDialog: plan,
			interactiveRebaseDialogRevision:
				$.model.interactiveRebaseDialogRevision + 1,
		}),
	FailedInspectInteractiveRebase: (
		$: GraphViewUpdateCtx,
		{
			actionLabel,
			error,
		}: { readonly actionLabel: string; readonly error: CommandError },
	) => $.evolve({ operationError: { action: actionLabel, error } }),
	ConfirmedInteractiveRebase: (
		$: GraphViewUpdateCtx,
		args: {
			readonly baseOid: string;
			readonly expectedBranchRef: string;
			readonly expectedHeadOid: string;
			readonly expectedUpstreamCommitCount: number;
			readonly entries: ReadonlyArray<InteractiveRebaseEntry>;
		},
	) => {
		const cmd = historyActions.planConfirmedInteractiveRebase(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		return cmd === null
			? $.model
			: $.evolve({
					interactiveRebaseDialog: null,
					operationError: null,
					operationNotice: null,
				}).run(cmd);
	},
	ClosedInteractiveRebaseDialog: ($: GraphViewUpdateCtx) =>
		$.evolve({ interactiveRebaseDialog: null }),
	RequestedCherryPick: (
		$: GraphViewUpdateCtx,
		args: {
			readonly commitHash: string;
			readonly expectedHeadRef: string | null;
			readonly expectedHeadOid: string;
		},
	) => {
		const next = historyActions.planCherryPick(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		return next.cmd === null
			? $.evolve(next.patch)
			: $.evolve(next.patch).run(next.cmd);
	},
};
