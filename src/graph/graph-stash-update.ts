import {
	type StashContextMenuFocusTarget,
	focusStashContextMenuItemCommand,
} from "../working-copy";
import type {
	ApplyStashResult,
	CommandError,
	CreateStashResult,
	DropStashResult,
} from "../ipc/bindings";
import { applyGraphPlan } from "./graph-commands";
import * as stashActions from "./graph-stash-actions";
import * as stashApplyActions from "./graph-stash-apply-actions";
import type { GraphViewUpdateCtx } from "./graph-view-model";

export const stashUpdateHandlers = {
	OpenedWorkingCopyMenu: (
		$: GraphViewUpdateCtx,
		args: {
			readonly changedFileCount: number;
			readonly x: number;
			readonly y: number;
		},
	) => {
		const next = stashActions.openWorkingCopyMenuTransition(
			$.reads.operations,
			$.props.repositoryId,
			args,
		);
		return $.evolve(next.patch).run(next.cmd);
	},
	OpenedStashMenu: (
		$: GraphViewUpdateCtx,
		args: {
			readonly stashRowId: string;
			readonly stashHash: string;
			readonly stashSelector: string | null;
			readonly stashMessage: string;
			readonly x: number;
			readonly y: number;
		},
	) => {
		const next = stashActions.openStashMenuTransition(
			$.reads.operations,
			$.props.repositoryId,
			args,
		);
		return $.evolve(next.patch).run(next.cmd);
	},
	ClosedStashContextMenu: ($: GraphViewUpdateCtx) => {
		const cmd = stashActions.focusStashContextMenuOpenerCommand($.model);
		const next = $.evolve({ stashContextMenu: null });
		return cmd !== null ? next.run(cmd) : next;
	},
	NavigatedStashContextMenu: (
		$: GraphViewUpdateCtx,
		{ target }: { readonly target: StashContextMenuFocusTarget },
	) => $.set($.model).run(focusStashContextMenuItemCommand(target)),
	RequestedCreateStash: ($: GraphViewUpdateCtx) => {
		const cmd = stashActions.planCreateStash(
			$.props.repositoryId,
			$.reads.operations,
		);
		const next = $.evolve({ stashContextMenu: null, stashError: null });
		return cmd !== null ? next.run(cmd) : next;
	},
	SucceededCreateStash: (
		$: GraphViewUpdateCtx,
		{ result }: { readonly result: CreateStashResult },
	) => applyGraphPlan($, stashActions.applyCreateStashResult($.model, result)),
	FailedCreateStash: (
		$: GraphViewUpdateCtx,
		{ error }: { readonly error: CommandError },
	) =>
		applyGraphPlan(
			$,
			stashActions.applyStashCommandFailure($.model, "Stash changes", error),
		),
	RequestedApplyStash: (
		$: GraphViewUpdateCtx,
		args: {
			readonly stashHash: string;
			readonly stashSelector: string | null;
			readonly stashMessage: string;
		},
	) => {
		const cmd = stashActions.planApplyOrPopStash(
			$.props.repositoryId,
			$.reads.operations,
			args,
			"apply",
		);
		const next = $.evolve({ stashContextMenu: null, stashError: null });
		return cmd !== null ? next.run(cmd) : next;
	},
	RequestedPopStash: (
		$: GraphViewUpdateCtx,
		args: {
			readonly stashHash: string;
			readonly stashSelector: string | null;
			readonly stashMessage: string;
		},
	) => {
		const cmd = stashActions.planApplyOrPopStash(
			$.props.repositoryId,
			$.reads.operations,
			args,
			"pop",
		);
		const next = $.evolve({ stashContextMenu: null, stashError: null });
		return cmd !== null ? next.run(cmd) : next;
	},
	SucceededApplyStash: (
		$: GraphViewUpdateCtx,
		{
			actionLabel,
			result,
		}: { readonly actionLabel: string; readonly result: ApplyStashResult },
	) =>
		applyGraphPlan(
			$,
			stashActions.applyStashApplyResult($.model, actionLabel, result),
		),
	FailedApplyStash: (
		$: GraphViewUpdateCtx,
		{
			actionLabel,
			error,
		}: { readonly actionLabel: string; readonly error: CommandError },
	) =>
		applyGraphPlan(
			$,
			stashActions.applyStashCommandFailure($.model, actionLabel, error),
		),
	RequestedDropStash: (
		$: GraphViewUpdateCtx,
		args: {
			readonly stashHash: string;
			readonly stashSelector: string | null;
			readonly stashMessage: string;
		},
	) =>
		$.evolve(
			stashActions.requestDropStashPatch(
				$.model,
				$.reads.operations,
				$.props.repositoryId,
				args,
			),
		),
	ClosedDropStashDialog: ($: GraphViewUpdateCtx) =>
		$.evolve({ dropStashDialog: null }),
	ConfirmedDropStash: (
		$: GraphViewUpdateCtx,
		args: {
			readonly stashHash: string;
			readonly stashSelector: string | null;
			readonly stashMessage: string;
		},
	) => {
		const cmd = stashActions.planConfirmedDropStash(
			$.props.repositoryId,
			$.reads.operations,
			args,
		);
		return cmd === null
			? $.model
			: $.evolve({ dropStashDialog: null, stashError: null }).run(cmd);
	},
	SucceededDropStash: (
		$: GraphViewUpdateCtx,
		{ result }: { readonly result: DropStashResult },
	) => applyGraphPlan($, stashActions.applyDropStashResult($.model, result)),
	FailedDropStash: (
		$: GraphViewUpdateCtx,
		{ error }: { readonly error: CommandError },
	) =>
		applyGraphPlan(
			$,
			stashActions.applyStashCommandFailure($.model, "Drop stash", error),
		),
	DismissedStashError: ($: GraphViewUpdateCtx) =>
		$.evolve({ stashError: null }),
	RequestedAbortStashApply: ($: GraphViewUpdateCtx) => {
		const patch = stashApplyActions.requestAbortStashApplyPatch(
			$.model,
			$.reads.operations,
			$.props.repositoryId,
		);
		return patch === null ? $.model : $.evolve(patch);
	},
	ClosedAbortStashApplyDialog: ($: GraphViewUpdateCtx) =>
		$.evolve({ abortStashApplyDialog: null }),
	ConfirmedAbortStashApply: (
		$: GraphViewUpdateCtx,
		{ stashHash }: { readonly stashHash: string },
	) => {
		const planned = stashApplyActions.planConfirmedAbortStashApply(
			$.model,
			$.reads.operations,
			$.props.repositoryId,
			stashHash,
		);
		return planned === null
			? $.model
			: $.evolve(planned.patch).run(planned.cmd);
	},
	FinishedAbortStashApply: (
		$: GraphViewUpdateCtx,
		{ error }: { readonly error: CommandError | null },
	) =>
		applyGraphPlan(
			$,
			stashApplyActions.applyAbortStashApplyOutcome($.model, error),
		),
};
