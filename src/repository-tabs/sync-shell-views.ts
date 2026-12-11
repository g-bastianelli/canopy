import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { OperationGate } from "../components";
import type {
	PullStrategy,
	PullTarget,
	PushMode,
	PushTarget,
} from "../ipc/bindings";
import {
	type PullStrategyChoice,
	PullStrategyDialog,
	renderSyncFailureReport,
} from "../sync";
import { isPushTargetPushable } from "./push-shell";
import type {
	DivergentPullState,
	PendingSyncAction,
	SyncErrorEntry,
} from "./sync-shell";

export function renderActiveSyncErrorBanner<Msg>(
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
		const retryDisabled = isBusy || options.pullTarget?.kind !== "available";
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

export function renderActivePullStrategyDialog<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly repositoryId: string;
		readonly divergent: DivergentPullState | null;
		readonly pendingAction: PendingSyncAction | null;
		readonly onSelectStrategy: (
			strategy: PullStrategyChoice,
			branchIdentity: string,
			upstreamIdentity: string,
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
				options.onSelectStrategy(strategy, branchIdentity, upstreamIdentity),
			Closed: () => options.onClose,
		},
	});
}
