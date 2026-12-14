import type {
	CommandError,
	InteractiveRebaseEntry,
	InteractiveRebasePlan,
	OperationActionResult,
	RebasePlan,
} from "../ipc/bindings";
import { applyGraphPlan } from "./graph-commands";
import * as historyActions from "./graph-history-actions";
import { applyOperationActionSuccess } from "./graph-operation-reload";
import type { GraphViewUpdateCtx } from "./graph-view-model";
import { transitionRequestedReload } from "./graph-view-transitions";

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
			$.model,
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
		{
			plan,
			generation,
		}: { readonly plan: InteractiveRebasePlan; readonly generation: number },
	) =>
		generation !== $.model.interactiveRebaseInspectGeneration ||
		$.model.interactiveRebaseSubmitting
			? $.model
			: $.evolve({
					interactiveRebaseDialog: plan,
					interactiveRebaseDialogRevision:
						$.model.interactiveRebaseDialogRevision + 1,
					interactiveRebaseSubmitting: false,
					interactiveRebaseError: null,
				}),
	FailedInspectInteractiveRebase: (
		$: GraphViewUpdateCtx,
		{
			actionLabel,
			error,
			generation,
		}: {
			readonly actionLabel: string;
			readonly error: CommandError;
			readonly generation: number;
		},
	) =>
		generation !== $.model.interactiveRebaseInspectGeneration
			? $.model
			: $.evolve({ operationError: { action: actionLabel, error } }),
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
		if ($.model.interactiveRebaseSubmitting) {
			return $.model;
		}
		const cmd = historyActions.planConfirmedInteractiveRebase(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		// Keep the dialog mounted until git starts so the user's edited list survives a refusal.
		return cmd === null
			? $.model
			: $.evolve({
					interactiveRebaseSubmitting: true,
					interactiveRebaseError: null,
					operationError: null,
					operationNotice: null,
				}).run(cmd);
	},
	SucceededStartInteractiveRebase: (
		$: GraphViewUpdateCtx,
		{ result }: { readonly result: OperationActionResult },
	) =>
		applyGraphPlan(
			$,
			applyOperationActionSuccess(
				{
					...$.model,
					interactiveRebaseDialog: null,
					interactiveRebaseSubmitting: false,
					interactiveRebaseError: null,
				},
				$.reads.operations,
				$.props.repositoryId,
				result,
			),
		),
	FailedStartInteractiveRebase: (
		$: GraphViewUpdateCtx,
		{ error }: { readonly error: CommandError },
	) => {
		const next = transitionRequestedReload({
			...$.model,
			interactiveRebaseSubmitting: false,
			interactiveRebaseError: error,
		});
		return applyGraphPlan($, next);
	},
	DismissedInteractiveRebaseError: ($: GraphViewUpdateCtx) =>
		$.evolve({ interactiveRebaseError: null }),
	ClosedInteractiveRebaseDialog: ($: GraphViewUpdateCtx) =>
		$.model.interactiveRebaseSubmitting
			? $.model
			: $.evolve({
					interactiveRebaseDialog: null,
					interactiveRebaseError: null,
				}),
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
