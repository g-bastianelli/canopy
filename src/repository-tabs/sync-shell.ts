import { Schema } from "effect";
import type { OperationGate } from "../components";
import type {
	CommandError,
	PullExplicitTarget,
	PullStrategy,
	TabEntry,
} from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import {
	clearRepositorySyncMapEntry,
	PullExplicitTargetSchema,
	PullStrategySchema,
	PushModeSchema,
	pruneRepositorySyncMapEntries,
	readRepositorySyncState,
	setRepositorySyncMapEntry,
	type SyncStateValue,
} from "../sync";
import type { PushRejectedState, PushRemotePickerState } from "./push-shell";

const SyncActionLabelSchema = Schema.Literals([
	"Fetch",
	"Pull",
	"Pull with rebase",
	"Pull with merge",
	"Push",
	"Force push with lease",
]);

export const SyncErrorEntrySchema = Schema.Struct({
	action: SyncActionLabelSchema,
	strategy: Schema.NullOr(PullStrategySchema),
	expectedBranchIdentity: Schema.NullOr(Schema.String),
	expectedUpstreamIdentity: Schema.NullOr(Schema.String),
	explicitTarget: Schema.NullOr(PullExplicitTargetSchema),
	pushMode: Schema.NullOr(PushModeSchema),
	error: CommandErrorSchema,
});
export type SyncErrorEntry = typeof SyncErrorEntrySchema.Type;

export const DivergentPullStateSchema = Schema.Struct({
	branch: Schema.String,
	branchIdentity: Schema.String,
	upstream: Schema.String,
	upstreamIdentity: Schema.String,
	explicitTarget: Schema.NullOr(PullExplicitTargetSchema),
	ahead: Schema.Finite,
	behind: Schema.Finite,
});
export type DivergentPullState = typeof DivergentPullStateSchema.Type;

export const PendingSyncActionSchema = Schema.Literals([
	"fetch",
	"pull",
	"push",
]);
export type PendingSyncAction = typeof PendingSyncActionSchema.Type;

export interface SyncModelSlice {
	readonly syncErrorsByRepository: Readonly<Record<string, SyncErrorEntry>>;
	readonly divergentPullByRepository: Readonly<
		Record<string, DivergentPullState>
	>;
	readonly pushRemotePickerByRepository: Readonly<
		Record<string, PushRemotePickerState>
	>;
	readonly pushRejectedByRepository: Readonly<
		Record<string, PushRejectedState>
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
		pushRemotePickerByRepository: pruneRepositorySyncMapEntries(
			slice.pushRemotePickerByRepository,
			openRepositoryIds,
		),
		pushRejectedByRepository: pruneRepositorySyncMapEntries(
			slice.pushRejectedByRepository,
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
				explicitTarget: null,
				pushMode: null,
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
	explicitTarget: PullExplicitTarget | null = null,
) {
	if (gate.busy || repositoryId in slice.pendingSyncByRepository) {
		return null;
	}
	if (
		strategy === "default" &&
		explicitTarget === null &&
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
		pushRemotePickerByRepository: clearRepositorySyncMapEntry(
			slice.pushRemotePickerByRepository,
			repositoryId,
		),
		pushRejectedByRepository: clearRepositorySyncMapEntry(
			slice.pushRejectedByRepository,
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
	explicitTarget: PullExplicitTarget | null,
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
					explicitTarget,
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
				explicitTarget,
				pushMode: null,
				error,
			},
		),
	};
}
