import { Command, type Component, View } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
	type OperationGate,
	type OperationStateKey,
	readOperationGate,
	renderCommandErrorNotice,
} from "../components";
import type { PullStrategy, PullTarget, TabEntry } from "../ipc/bindings";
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
	renderActivePullStrategyDialog,
	renderActiveSyncErrorBanner,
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

function dispatchPull(
	$: RepositoryShellUpdateCtx,
	repositoryId: string,
	strategy: PullStrategy,
	expectedBranch: string | null = null,
	expectedUpstream: string | null = null,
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
			expectedBranch,
			expectedUpstream,
		}).pipe(
			Command.match({
				onSuccess: () => RepositoryShellMessage.SucceededPull({ repositoryId }),
				onFailure: (error) =>
					RepositoryShellMessage.FailedPull({
						repositoryId,
						strategy,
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
			branch,
			upstream,
		}: {
			readonly repositoryId: string;
			readonly strategy: "rebase" | "merge";
			readonly branch: string;
			readonly upstream: string;
		},
	) => dispatchPull($, repositoryId, strategy, branch, upstream),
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
			error,
		}: {
			readonly repositoryId: string;
			readonly strategy: PullStrategy;
			readonly error: Parameters<typeof applyPullFailure>[3];
		},
	) => $.evolve(applyPullFailure($.model, repositoryId, strategy, error)),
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
					onRetryFetch: RepositoryShellMessage.ClickedFetch({
						repositoryId: activeRepoId,
					}),
					onRetryPull: (strategy) =>
						RepositoryShellMessage.ClickedPull({
							repositoryId: activeRepoId,
							strategy,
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
		onSelectStrategy: (strategy, branch, upstream) =>
			RepositoryShellMessage.SelectedPullStrategy({
				repositoryId: activeRepoId,
				strategy,
				branch,
				upstream,
			}),
		onClose: RepositoryShellMessage.ClosedPullStrategyDialog({
			repositoryId: activeRepoId,
		}),
	});
}
