import type { ActiveRepositoryOperation } from "../history";
import type { CommandError, OperationActionResult } from "../ipc/bindings";
import { applyGraphPlan } from "./graph-commands";
import * as operationActions from "./graph-operation-actions";
import type { GraphViewUpdateCtx } from "./graph-view-model";

export const operationUpdateHandlers = {
	RequestedContinueOperation: ($: GraphViewUpdateCtx) => {
		const planned = operationActions.planContinueOperation(
			$.model,
			$.props.repositoryId,
			$.reads.operations,
		);
		return planned === null
			? $.model
			: $.evolve(planned.patch).run(planned.cmd);
	},
	RequestedSkipOperation: ($: GraphViewUpdateCtx) => {
		const planned = operationActions.planSkipOperation(
			$.model,
			$.props.repositoryId,
			$.reads.operations,
		);
		return planned === null
			? $.model
			: $.evolve(planned.patch).run(planned.cmd);
	},
	RequestedAbortOperation: ($: GraphViewUpdateCtx) => {
		const patch = operationActions.requestAbortOperationPatch(
			$.model,
			$.props.repositoryId,
			$.reads.operations,
		);
		return patch === null ? $.model : $.evolve(patch);
	},
	ClosedAbortOperationDialog: ($: GraphViewUpdateCtx) =>
		$.evolve({ abortOperationDialog: null }),
	ConfirmedAbortOperation: (
		$: GraphViewUpdateCtx,
		{ operation }: { readonly operation: ActiveRepositoryOperation },
	) => {
		const planned = operationActions.planConfirmedAbortOperation(
			$.model,
			$.props.repositoryId,
			$.reads.operations,
			operation,
		);
		return planned === null
			? $.model
			: $.evolve(planned.patch).run(planned.cmd);
	},
	SucceededOperationAction: (
		$: GraphViewUpdateCtx,
		{ result }: { readonly result: OperationActionResult },
	) =>
		applyGraphPlan(
			$,
			operationActions.applyOperationActionSuccess($.model, result),
		),
	FailedOperationAction: (
		$: GraphViewUpdateCtx,
		{
			actionLabel,
			error,
		}: { readonly actionLabel: string; readonly error: CommandError },
	) =>
		applyGraphPlan(
			$,
			operationActions.applyOperationActionFailure($.model, actionLabel, error),
		),
	DismissedOperationError: ($: GraphViewUpdateCtx) =>
		$.evolve({ operationError: null }),
};
