import { Schema } from "effect";
import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { OperationGate } from "../components";
import type {
	CommandError,
	PullStrategy,
	PullTarget,
	TabEntry,
} from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import {
	clearRepositorySyncMapEntry,
	type PullStrategyChoice,
	PullStrategyDialog,
	PullStrategySchema,
	pruneRepositorySyncMapEntries,
	readRepositorySyncState,
	renderSyncFailureReport,
	setRepositorySyncMapEntry,
	type SyncStateValue,
} from "../sync";

const SyncActionLabelSchema = Schema.Literals([
	"Fetch",
	"Pull",
	"Pull with rebase",
	"Pull with merge",
]);

export const SyncErrorEntrySchema = Schema.Struct({
	action: SyncActionLabelSchema,
	strategy: Schema.NullOr(PullStrategySchema),
	expectedBranchIdentity: Schema.NullOr(Schema.String),
	expectedUpstreamIdentity: Schema.NullOr(Schema.String),
	error: CommandErrorSchema,
});
export type SyncErrorEntry = typeof SyncErrorEntrySchema.Type;

export const DivergentPullStateSchema = Schema.Struct({
	branch: Schema.String,
	branchIdentity: Schema.String,
	upstream: Schema.String,
	upstreamIdentity: Schema.String,
	ahead: Schema.Finite,
	behind: Schema.Finite,
});
export type DivergentPullState = typeof DivergentPullStateSchema.Type;

export const PendingSyncActionSchema = Schema.Literals(["fetch", "pull"]);
export type PendingSyncAction = typeof PendingSyncActionSchema.Type;

export interface SyncModelSlice {
	readonly syncErrorsByRepository: Readonly<Record<string, SyncErrorEntry>>;
	readonly divergentPullByRepository: Readonly<
		Record<string, DivergentPullState>
	>;
	readonly pendingSyncByRepository: Readonly<Record<string, PendingSyncAction>>;
	readonly expandedAutoFetchErrorRepositoryId: string | null;
}

function assertNeverPullStrategy(value: never): never {
	throw new Error(`Unexpected pull strategy: ${JSON.stringify(value)}`);
}

function pullActionLabel(
	strategy: PullStrategy,
): "Pull" | "Pull with rebase" | "Pull with merge" {
	switch (strategy) {
		case "default": {
			return "Pull";
		}
		case "rebase": {
			return "Pull with rebase";
		}
		case "merge": {
			return "Pull with merge";
		}
		default: {
			return assertNeverPullStrategy(strategy);
		}
	}
}

export function pruneSyncShellForTabs(
	slice: SyncModelSlice,
	tabs: ReadonlyArray<TabEntry>,
) {
	const openRepositoryIds = new Set(
		tabs.flatMap((tab) => (tab.status === "open" ? [tab.repository.id] : [])),
	);
	const expandedAutoFetchErrorRepositoryId =
		slice.expandedAutoFetchErrorRepositoryId !== null &&
		openRepositoryIds.has(slice.expandedAutoFetchErrorRepositoryId)
			? slice.expandedAutoFetchErrorRepositoryId
			: null;
	return {
		syncErrorsByRepository: pruneRepositorySyncMapEntries(
			slice.syncErrorsByRepository,
			openRepositoryIds,
		),
		divergentPullByRepository: pruneRepositorySyncMapEntries(
			slice.divergentPullByRepository,
			openRepositoryIds,
		),
		pendingSyncByRepository: pruneRepositorySyncMapEntries(
			slice.pendingSyncByRepository,
			openRepositoryIds,
		),
		expandedAutoFetchErrorRepositoryId,
	};
}

export function planStartFetch(
	slice: SyncModelSlice,
	gate: OperationGate,
	repositoryId: string,
) {
	if (gate.busy || repositoryId in slice.pendingSyncByRepository) {
		return null;
	}
	return {
		syncErrorsByRepository: clearRepositorySyncMapEntry(
			slice.syncErrorsByRepository,
			repositoryId,
		),
		pendingSyncByRepository: setRepositorySyncMapEntry(
			slice.pendingSyncByRepository,
			repositoryId,
			"fetch" as const,
		),
	};
}

export function applyFetchSuccess(slice: SyncModelSlice, repositoryId: string) {
	return {
		syncErrorsByRepository: clearRepositorySyncMapEntry(
			slice.syncErrorsByRepository,
			repositoryId,
		),
		pendingSyncByRepository: clearRepositorySyncMapEntry(
			slice.pendingSyncByRepository,
			repositoryId,
		),
		expandedAutoFetchErrorRepositoryId:
			slice.expandedAutoFetchErrorRepositoryId === repositoryId
				? null
				: slice.expandedAutoFetchErrorRepositoryId,
	};
}

export function applyFetchFailure(
	slice: SyncModelSlice,
	repositoryId: string,
	error: CommandError,
) {
	return {
		syncErrorsByRepository: setRepositorySyncMapEntry(
			slice.syncErrorsByRepository,
			repositoryId,
			{
				action: "Fetch" as const,
				strategy: null,
				expectedBranchIdentity: null,
				expectedUpstreamIdentity: null,
				error,
			},
		),
		pendingSyncByRepository: clearRepositorySyncMapEntry(
			slice.pendingSyncByRepository,
			repositoryId,
		),
	};
}

export function planStartPull(
	slice: SyncModelSlice,
	gate: OperationGate,
	syncState: SyncStateValue,
	repositoryId: string,
	strategy: PullStrategy,
) {
	if (gate.busy || repositoryId in slice.pendingSyncByRepository) {
		return null;
	}
	if (
		strategy === "default" &&
		readRepositorySyncState(syncState, repositoryId).pullTarget?.kind !==
			"available"
	) {
		return null;
	}
	return {
		syncErrorsByRepository: clearRepositorySyncMapEntry(
			slice.syncErrorsByRepository,
			repositoryId,
		),
		divergentPullByRepository: clearRepositorySyncMapEntry(
			slice.divergentPullByRepository,
			repositoryId,
		),
		pendingSyncByRepository: setRepositorySyncMapEntry(
			slice.pendingSyncByRepository,
			repositoryId,
			"pull" as const,
		),
	};
}

export function applyPullSuccess(slice: SyncModelSlice, repositoryId: string) {
	return {
		syncErrorsByRepository: clearRepositorySyncMapEntry(
			slice.syncErrorsByRepository,
			repositoryId,
		),
		divergentPullByRepository: clearRepositorySyncMapEntry(
			slice.divergentPullByRepository,
			repositoryId,
		),
		pendingSyncByRepository: clearRepositorySyncMapEntry(
			slice.pendingSyncByRepository,
			repositoryId,
		),
	};
}

export function applyPullFailure(
	slice: SyncModelSlice,
	repositoryId: string,
	strategy: PullStrategy,
	expectedBranchIdentity: string | null,
	expectedUpstreamIdentity: string | null,
	error: CommandError,
) {
	const pendingSyncByRepository = clearRepositorySyncMapEntry(
		slice.pendingSyncByRepository,
		repositoryId,
	);
	if (error.failureClass.kind === "DivergentPullWithoutStrategy") {
		return {
			pendingSyncByRepository,
			syncErrorsByRepository: clearRepositorySyncMapEntry(
				slice.syncErrorsByRepository,
				repositoryId,
			),
			divergentPullByRepository: setRepositorySyncMapEntry(
				slice.divergentPullByRepository,
				repositoryId,
				{
					branch: error.failureClass.branch,
					branchIdentity: error.failureClass.branchIdentity,
					upstream: error.failureClass.upstream,
					upstreamIdentity: error.failureClass.upstreamIdentity,
					ahead: error.failureClass.ahead,
					behind: error.failureClass.behind,
				},
			),
		};
	}
	return {
		pendingSyncByRepository,
		syncErrorsByRepository: setRepositorySyncMapEntry(
			slice.syncErrorsByRepository,
			repositoryId,
			{
				action: pullActionLabel(strategy),
				strategy,
				expectedBranchIdentity,
				expectedUpstreamIdentity,
				error,
			},
		),
	};
}

export function renderActiveSyncErrorBanner<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly errorEntry: SyncErrorEntry | null;
		readonly gate: OperationGate;
		readonly pendingAction: PendingSyncAction | null;
		readonly pullTarget: PullTarget | null;
		readonly onRetryFetch: Msg;
		readonly onRetryPull: (
			strategy: PullStrategy,
			expectedBranchIdentity: string | null,
			expectedUpstreamIdentity: string | null,
		) => Msg;
		readonly onDismiss: Msg;
	},
): View.Content<Msg> {
	const entry = options.errorEntry;
	if (entry === null) {
		return View.text("");
	}
	const isBusy = options.gate.busy || options.pendingAction !== null;
	if (entry.strategy === null) {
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
