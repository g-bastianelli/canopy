import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { type OperationGate, renderCommandErrorNotice } from "../components";
import type {
	PullExplicitTarget,
	PullStrategy,
	PullTarget,
	PushMode,
	PushTarget,
	TabEntry,
} from "../ipc/bindings";
import {
	type PullStrategyChoice,
	PullStrategyDialog,
	readRepositorySyncState,
	renderAutoFetchFailureNotice,
	renderSyncFailureReport,
	type SyncStateValue,
} from "../sync";
import { renderWorktreeNotice } from "../worktrees";
import { isPushTargetPushable } from "./push-shell";
import {
	RepositoryShellMessage,
	type RepositoryShellModel,
} from "./repository-shell-model";
import type {
	DivergentPullState,
	PendingSyncAction,
	SyncErrorEntry,
} from "./sync-shell";

function renderActiveSyncErrorBanner<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly errorEntry: SyncErrorEntry | null;
		readonly gate: OperationGate;
		readonly pendingAction: PendingSyncAction | null;
		readonly pullTarget: PullTarget | null;
		readonly pushTarget: PushTarget | null;
		readonly onRetryFetch: Msg;
		readonly onRetryPull: (
			strategy: PullStrategy,
			expectedBranchIdentity: string | null,
			expectedUpstreamIdentity: string | null,
			explicitTarget: PullExplicitTarget | null,
		) => Msg;
		readonly onRetryPush: (mode: PushMode) => Msg;
		readonly onDismiss: Msg;
	},
): View.Content<Msg> {
	const entry = options.errorEntry;
	if (entry === null) {
		return View.text("");
	}
	const isBusy = options.gate.busy || options.pendingAction !== null;
	if (entry.strategy !== null) {
		const retryDisabled =
			isBusy ||
			(entry.explicitTarget === null &&
				options.pullTarget?.kind !== "available");
		return renderSyncFailureReport(h, {
			action: entry.action,
			error: entry.error,
			onDismiss: options.onDismiss,
			retry: {
				label: "Retry",
				onRetry: options.onRetryPull(
					entry.strategy,
					entry.expectedBranchIdentity,
					entry.expectedUpstreamIdentity,
					entry.explicitTarget,
				),
				disabled: retryDisabled,
			},
		});
	}
	if (entry.pushMode !== null) {
		if (entry.pushMode.kind === "forceWithLease") {
			return renderSyncFailureReport(h, {
				action: entry.action,
				error: entry.error,
				onDismiss: options.onDismiss,
			});
		}
		const retryDisabled = isBusy || !isPushTargetPushable(options.pushTarget);
		return renderSyncFailureReport(h, {
			action: entry.action,
			error: entry.error,
			onDismiss: options.onDismiss,
			retry: {
				label: "Retry",
				onRetry: options.onRetryPush(entry.pushMode),
				disabled: retryDisabled,
			},
		});
	}
	return renderSyncFailureReport(h, {
		action: entry.action,
		error: entry.error,
		onDismiss: options.onDismiss,
		retry: {
			label: "Retry",
			onRetry: options.onRetryFetch,
			disabled: isBusy,
		},
	});
}

function renderActivePullStrategyDialog<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly repositoryId: string;
		readonly divergent: DivergentPullState | null;
		readonly pendingAction: PendingSyncAction | null;
		readonly onSelectStrategy: (
			strategy: PullStrategyChoice,
			branchIdentity: string,
			upstreamIdentity: string,
			explicitTarget: PullExplicitTarget | null,
		) => Msg;
		readonly onClose: Msg;
	},
) {
	const divergent = options.divergent;
	if (divergent === null) {
		return View.text("");
	}
	return PullStrategyDialog(h, {
		key: `pull-strategy-${options.repositoryId}-${divergent.branchIdentity}-${divergent.upstreamIdentity}-${divergent.ahead}-${divergent.behind}`,
		props: {
			repositoryId: options.repositoryId,
			branch: divergent.branch,
			branchIdentity: divergent.branchIdentity,
			upstream: divergent.upstream,
			upstreamIdentity: divergent.upstreamIdentity,
			ahead: divergent.ahead,
			behind: divergent.behind,
			pending: options.pendingAction !== null,
		},
		onEmit: {
			SelectedStrategy: ({ strategy, branchIdentity, upstreamIdentity }) =>
				options.onSelectStrategy(
					strategy,
					branchIdentity,
					upstreamIdentity,
					divergent.explicitTarget,
				),
			Closed: () => options.onClose,
		},
	});
}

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
						explicitTarget,
					) =>
						RepositoryShellMessage.RetriedPull({
							repositoryId: activeRepoId,
							strategy,
							expectedBranchIdentity,
							expectedUpstreamIdentity,
							explicitTarget,
						}),
					onRetryPush: (mode) =>
						RepositoryShellMessage.RetriedPush({
							repositoryId: activeRepoId,
							mode,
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
		onSelectStrategy: (
			strategy,
			branchIdentity,
			upstreamIdentity,
			explicitTarget,
		) =>
			RepositoryShellMessage.SelectedPullStrategy({
				repositoryId: activeRepoId,
				strategy,
				branchIdentity,
				upstreamIdentity,
				explicitTarget,
			}),
		onClose: RepositoryShellMessage.ClosedPullStrategyDialog({
			repositoryId: activeRepoId,
		}),
	});
}
