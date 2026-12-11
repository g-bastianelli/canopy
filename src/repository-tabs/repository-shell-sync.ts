import { Command, type Component } from "effect/ui";
import { type OperationStateKey, readOperationGate } from "../components";
import type { PullExplicitTarget, PullStrategy } from "../ipc/bindings";
import {
	clearRepositorySyncMapEntry,
	FetchAllRemotes,
	PullCurrentBranch,
	type SyncStateKey,
} from "../sync";
import {
	RepositoryShellMessage,
	type RepositoryShellModel,
} from "./repository-shell-model";
import {
	applyFetchFailure,
	applyFetchSuccess,
	applyPullFailure,
	applyPullSuccess,
	planStartFetch,
	planStartPull,
} from "./sync-shell";

type RepositoryShellUpdateCtx = Component.Update<
	RepositoryShellModel,
	RepositoryShellMessage,
	never,
	{},
	{},
	RepositoryShellMessage,
	{
		readonly operations: typeof OperationStateKey;
		readonly sync: typeof SyncStateKey;
	}
>;

export function dispatchPull(
	$: RepositoryShellUpdateCtx,
	repositoryId: string,
	strategy: PullStrategy,
	expectedBranchIdentity: string | null = null,
	expectedUpstreamIdentity: string | null = null,
	explicitTarget: PullExplicitTarget | null = null,
) {
	const patch = planStartPull(
		$.model,
		readOperationGate($.reads.operations, repositoryId),
		$.reads.sync,
		repositoryId,
		strategy,
		explicitTarget,
	);
	if (patch === null) {
		return $.model;
	}
	return $.evolve(patch).run(
		PullCurrentBranch.make({
			repositoryId,
			strategy,
			expectedBranchIdentity,
			expectedUpstreamIdentity,
			explicitTarget,
		}).pipe(
			Command.match({
				onSuccess: () => RepositoryShellMessage.SucceededPull({ repositoryId }),
				onFailure: (error) =>
					RepositoryShellMessage.FailedPull({
						repositoryId,
						strategy,
						expectedBranchIdentity,
						expectedUpstreamIdentity,
						explicitTarget,
						error,
					}),
			}),
		),
	);
}

export const syncUpdateHandlers = {
	ClickedFetch: (
		$: RepositoryShellUpdateCtx,
		{ repositoryId }: { readonly repositoryId: string },
	) => {
		const patch = planStartFetch(
			$.model,
			readOperationGate($.reads.operations, repositoryId),
			repositoryId,
		);
		if (patch === null) {
			return $.model;
		}
		return $.evolve(patch).run(
			FetchAllRemotes.make({ repositoryId }).pipe(
				Command.match({
					onSuccess: () =>
						RepositoryShellMessage.SucceededFetch({ repositoryId }),
					onFailure: (error) =>
						RepositoryShellMessage.FailedFetch({ repositoryId, error }),
				}),
			),
		);
	},
	SucceededFetch: (
		$: RepositoryShellUpdateCtx,
		{ repositoryId }: { readonly repositoryId: string },
	) => $.evolve(applyFetchSuccess($.model, repositoryId)),
	FailedFetch: (
		$: RepositoryShellUpdateCtx,
		{
			repositoryId,
			error,
		}: {
			readonly repositoryId: string;
			readonly error: RepositoryShellModel["shellError"] extends infer _
				? Parameters<typeof applyFetchFailure>[2]
				: never;
		},
	) => $.evolve(applyFetchFailure($.model, repositoryId, error)),
	ClickedPull: (
		$: RepositoryShellUpdateCtx,
		{
			repositoryId,
			strategy,
		}: { readonly repositoryId: string; readonly strategy: PullStrategy },
	) => dispatchPull($, repositoryId, strategy),
	SelectedPullStrategy: (
		$: RepositoryShellUpdateCtx,
		{
			repositoryId,
			strategy,
			branchIdentity,
			upstreamIdentity,
			explicitTarget,
		}: {
			readonly repositoryId: string;
			readonly strategy: "rebase" | "merge";
			readonly branchIdentity: string;
			readonly upstreamIdentity: string;
			readonly explicitTarget: PullExplicitTarget | null;
		},
	) =>
		dispatchPull(
			$,
			repositoryId,
			strategy,
			branchIdentity,
			explicitTarget !== null ? null : upstreamIdentity,
			explicitTarget,
		),
	RetriedPull: (
		$: RepositoryShellUpdateCtx,
		{
			repositoryId,
			strategy,
			expectedBranchIdentity,
			expectedUpstreamIdentity,
			explicitTarget,
		}: {
			readonly repositoryId: string;
			readonly strategy: PullStrategy;
			readonly expectedBranchIdentity: string | null;
			readonly expectedUpstreamIdentity: string | null;
			readonly explicitTarget: PullExplicitTarget | null;
		},
	) =>
		dispatchPull(
			$,
			repositoryId,
			strategy,
			expectedBranchIdentity,
			expectedUpstreamIdentity,
			explicitTarget,
		),
	ClosedPullStrategyDialog: (
		$: RepositoryShellUpdateCtx,
		{ repositoryId }: { readonly repositoryId: string },
	) =>
		$.evolve({
			divergentPullByRepository: clearRepositorySyncMapEntry(
				$.model.divergentPullByRepository,
				repositoryId,
			),
		}),
	SucceededPull: (
		$: RepositoryShellUpdateCtx,
		{ repositoryId }: { readonly repositoryId: string },
	) => $.evolve(applyPullSuccess($.model, repositoryId)),
	FailedPull: (
		$: RepositoryShellUpdateCtx,
		{
			repositoryId,
			strategy,
			expectedBranchIdentity,
			expectedUpstreamIdentity,
			explicitTarget,
			error,
		}: {
			readonly repositoryId: string;
			readonly strategy: PullStrategy;
			readonly expectedBranchIdentity: string | null;
			readonly expectedUpstreamIdentity: string | null;
			readonly explicitTarget: PullExplicitTarget | null;
			readonly error: Parameters<typeof applyPullFailure>[6];
		},
	) =>
		$.evolve(
			applyPullFailure(
				$.model,
				repositoryId,
				strategy,
				expectedBranchIdentity,
				expectedUpstreamIdentity,
				explicitTarget,
				error,
			),
		),
	ClickedDismissSyncError: (
		$: RepositoryShellUpdateCtx,
		{ repositoryId }: { readonly repositoryId: string },
	) =>
		$.evolve({
			syncErrorsByRepository: clearRepositorySyncMapEntry(
				$.model.syncErrorsByRepository,
				repositoryId,
			),
		}),
	ToggledAutoFetchError: (
		$: RepositoryShellUpdateCtx,
		{ repositoryId }: { readonly repositoryId: string },
	) =>
		$.evolve({
			expandedAutoFetchErrorRepositoryId:
				$.model.expandedAutoFetchErrorRepositoryId === repositoryId
					? null
					: repositoryId,
		}),
	ClickedDismissAutoFetchError: ($: RepositoryShellUpdateCtx) =>
		$.evolve({ expandedAutoFetchErrorRepositoryId: null }),
};
