import { Command, type Component, View } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
	type OperationGate,
	type OperationStateKey,
	readOperationGate,
	renderCommandErrorNotice,
} from "../components";
import type {
	PullStrategy,
	PullTarget,
	PushTarget,
	TabEntry,
} from "../ipc/bindings";
import {
	clearRepositorySyncMapEntry,
	FetchAllRemotes,
	PullCurrentBranch,
	readRepositorySyncState,
	renderAutoFetchFailureNotice,
	type SyncStateKey,
	type SyncStateValue,
} from "../sync";
import { renderWorktreeNotice } from "../worktrees";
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
import {
	renderActivePullStrategyDialog,
	renderActiveSyncErrorBanner,
} from "./sync-shell-views";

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
) {
	const patch = planStartPull(
		$.model,
		readOperationGate($.reads.operations, repositoryId),
		$.reads.sync,
		repositoryId,
		strategy,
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
		}).pipe(
			Command.match({
				onSuccess: () => RepositoryShellMessage.SucceededPull({ repositoryId }),
				onFailure: (error) =>
					RepositoryShellMessage.FailedPull({
						repositoryId,
						strategy,
						expectedBranchIdentity,
						expectedUpstreamIdentity,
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
		}: {
			readonly repositoryId: string;
			readonly strategy: "rebase" | "merge";
			readonly branchIdentity: string;
			readonly upstreamIdentity: string;
		},
	) =>
		dispatchPull($, repositoryId, strategy, branchIdentity, upstreamIdentity),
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
			error,
		}: {
			readonly repositoryId: string;
			readonly strategy: PullStrategy;
			readonly expectedBranchIdentity: string | null;
			readonly expectedUpstreamIdentity: string | null;
			readonly error: Parameters<typeof applyPullFailure>[5];
		},
	) =>
		$.evolve(
			applyPullFailure(
				$.model,
				repositoryId,
				strategy,
				expectedBranchIdentity,
				expectedUpstreamIdentity,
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

function findExpandedAutoFetchError(
	tabs: ReadonlyArray<TabEntry>,
	sync: SyncStateValue,
	expandedRepositoryId: string | null,
) {
	if (expandedRepositoryId === null) {
		return null;
	}
	const tab = tabs.find(
		(entry) =>
			entry.status === "open" && entry.repository.id === expandedRepositoryId,
	);
	if (tab === undefined || tab.status !== "open") {
		return null;
	}
	const state = readRepositorySyncState(sync, tab.repository.id);
	return state.autoFetch.state === "failed"
		? { repositoryName: tab.repository.name, error: state.autoFetch.error }
		: null;
}

export function renderShellFeedbackBanners(
	h: Html.H<RepositoryShellMessage>,
	model: RepositoryShellModel,
	sync: SyncStateValue,
	activeRepoId: string | null,
	activeGate: OperationGate,
	activePullTarget: PullTarget | null,
	activePushTarget: PushTarget | null,
) {
	const activeSyncError =
		activeRepoId !== null
			? (model.syncErrorsByRepository[activeRepoId] ?? null)
			: null;
	const activePendingSync =
		activeRepoId !== null
			? (model.pendingSyncByRepository[activeRepoId] ?? null)
			: null;
	const expandedAutoFetchError = findExpandedAutoFetchError(
		model.tabs,
		sync,
		model.expandedAutoFetchErrorRepositoryId,
	);

	return [
		model.shellError !== null
			? renderCommandErrorNotice(h, {
					action: model.shellError.action,
					error: model.shellError.error,
					onDismiss: RepositoryShellMessage.ClickedDismissError(),
				})
			: View.text(""),
		activeRepoId !== null
			? renderActiveSyncErrorBanner(h, {
					errorEntry: activeSyncError,
					gate: activeGate,
					pendingAction: activePendingSync,
					pullTarget: activePullTarget,
					pushTarget: activePushTarget,
					onRetryFetch: RepositoryShellMessage.ClickedFetch({
						repositoryId: activeRepoId,
					}),
					onRetryPull: (
						strategy,
						expectedBranchIdentity,
						expectedUpstreamIdentity,
					) =>
						strategy !== "default" &&
						expectedBranchIdentity !== null &&
						expectedUpstreamIdentity !== null
							? RepositoryShellMessage.SelectedPullStrategy({
									repositoryId: activeRepoId,
									strategy,
									branchIdentity: expectedBranchIdentity,
									upstreamIdentity: expectedUpstreamIdentity,
								})
							: RepositoryShellMessage.ClickedPull({
									repositoryId: activeRepoId,
									strategy: "default",
								}),
					onRetryPush: (mode) =>
						mode.kind === "setUpstream"
							? RepositoryShellMessage.ConfirmedPushRemote({
									repositoryId: activeRepoId,
									remoteIdentity: mode.remoteIdentity,
									branchIdentity: mode.expectedBranchIdentity,
								})
							: RepositoryShellMessage.ClickedPush({
									repositoryId: activeRepoId,
								}),
					onDismiss: RepositoryShellMessage.ClickedDismissSyncError({
						repositoryId: activeRepoId,
					}),
				})
			: View.text(""),
		expandedAutoFetchError !== null
			? renderAutoFetchFailureNotice(h, {
					repositoryName: expandedAutoFetchError.repositoryName,
					error: expandedAutoFetchError.error,
					onDismiss: RepositoryShellMessage.ClickedDismissAutoFetchError(),
				})
			: View.text(""),
		model.worktreeNotice !== null
			? renderWorktreeNotice(
					h,
					model.worktreeNotice,
					RepositoryShellMessage.ClickedDismissWorktreeNotice(),
				)
			: View.text(""),
	];
}

export function renderShellPullDialog(
	h: Html.H<RepositoryShellMessage>,
	model: RepositoryShellModel,
	activeRepoId: string | null,
) {
	if (activeRepoId === null) {
		return View.text("");
	}
	return renderActivePullStrategyDialog(h, {
		repositoryId: activeRepoId,
		divergent: model.divergentPullByRepository[activeRepoId] ?? null,
		pendingAction: model.pendingSyncByRepository[activeRepoId] ?? null,
		onSelectStrategy: (strategy, branchIdentity, upstreamIdentity) =>
			RepositoryShellMessage.SelectedPullStrategy({
				repositoryId: activeRepoId,
				strategy,
				branchIdentity,
				upstreamIdentity,
			}),
		onClose: RepositoryShellMessage.ClosedPullStrategyDialog({
			repositoryId: activeRepoId,
		}),
	});
}
