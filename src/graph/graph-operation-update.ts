import type { CommandError, OperationActionResult } from "../ipc/bindings";
import { applyGraphPlan } from "./graph-commands";
import * as operationActions from "./graph-operation-actions";
import {
	applyOperationActionFailure,
	applyOperationActionSuccess,
} from "./graph-operation-reload";
import type { OperationDialogState } from "./graph-operation-state";
import type { GraphViewUpdateCtx } from "./graph-view-model";

export const operationUpdateHandlers = {
	RequestedContinueOperation: ($: GraphViewUpdateCtx) => {
		const planned = operationActions.planContinueOperation(
			$.model,
			$.props.repositoryId,
			$.reads.operations,
		);
		if (planned === null) {
			return $.model;
		}
		return planned.kind === "confirmEmptyRebase"
			? $.evolve(planned.patch)
			: $.evolve(planned.patch).run(planned.cmd);
	},
	RequestedSkipOperation: ($: GraphViewUpdateCtx) => {
		const patch = operationActions.requestSkipOperationPatch(
			$.model,
			$.props.repositoryId,
			$.reads.operations,
		);
		return patch === null ? $.model : $.evolve(patch);
	},
	RequestedAbortOperation: ($: GraphViewUpdateCtx) => {
		const patch = operationActions.requestAbortOperationPatch(
			$.model,
			$.props.repositoryId,
			$.reads.operations,
		);
		return patch === null ? $.model : $.evolve(patch);
	},
	ClosedOperationDialog: ($: GraphViewUpdateCtx) =>
		$.evolve({ operationDialog: null }),
	ConfirmedOperationDialog: (
		$: GraphViewUpdateCtx,
		{ dialog }: { readonly dialog: OperationDialogState },
	) => {
		const planned = operationActions.planConfirmedOperationDialog(
			$.model,
			$.props.repositoryId,
			$.reads.operations,
			dialog,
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
			applyOperationActionSuccess(
				$.model,
				$.reads.operations,
				$.props.repositoryId,
				result,
			),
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
			applyOperationActionFailure(
				$.model,
				$.reads.operations,
				$.props.repositoryId,
				actionLabel,
				error,
			),
		),
	DismissedOperationError: ($: GraphViewUpdateCtx) =>
		$.evolve({ operationError: null }),
	DismissedOperationNotice: ($: GraphViewUpdateCtx) =>
		$.evolve({ operationNotice: null }),
};
