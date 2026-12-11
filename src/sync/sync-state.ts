import { Effect, Schema, Stream } from "effect";
import { Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type {
	AutoFetchState,
	PullTarget,
	PushTarget,
	RepositoryId,
	SyncTrigger,
} from "../ipc/bindings";
import { SyncIpc } from "./sync-ipc";
import {
	AutoFetchStateSchema,
	PullTargetSchema,
	PushTargetSchema,
	SyncEvent,
	SyncTriggerSchema,
} from "./sync-ipc-schemas";

const RepositorySyncEntrySchema = Schema.Struct({
	autoFetch: AutoFetchStateSchema,
	lastTrigger: Schema.NullOr(SyncTriggerSchema),
	pullTarget: Schema.NullOr(PullTargetSchema),
	pushTarget: Schema.NullOr(PushTargetSchema),
	statusRevision: Schema.Finite,
	triggerRevision: Schema.Finite,
	pullTargetRevision: Schema.Finite,
	pushTargetRevision: Schema.Finite,
});
type RepositorySyncEntry = typeof RepositorySyncEntrySchema.Type;

export const SyncStateValue = Schema.Struct({
	byRepository: Schema.Record(Schema.String, RepositorySyncEntrySchema),
});
export type SyncStateValue = typeof SyncStateValue.Type;

export const EMPTY_SYNC_STATE: SyncStateValue = {
	byRepository: {},
};

const DEFAULT_REPOSITORY_SYNC_STATE: RepositorySyncEntry = {
	autoFetch: { state: "idle" },
	lastTrigger: null,
	pullTarget: null,
	pushTarget: null,
	statusRevision: 0,
	triggerRevision: 0,
	pullTargetRevision: 0,
	pushTargetRevision: 0,
};

/**
 * Shared key exposing per-repository automatic-fetch status and D3 sync
 * triggers (`tabOpen`, `manualFetch`, `autoFetch`) across tabs.
 */
export const SyncStateKey = Component.sharedKey({
	name: "SyncState",
	schema: SyncStateValue,
});

export function readRepositorySyncState(
	state: SyncStateValue,
	repositoryId: RepositoryId,
): RepositorySyncEntry {
	return state.byRepository[repositoryId] ?? DEFAULT_REPOSITORY_SYNC_STATE;
}

export function setRepositorySyncMapEntry<T>(
	entries: Readonly<Record<string, T>>,
	repositoryId: RepositoryId,
	value: T,
): Record<string, T> {
	return {
		...entries,
		[repositoryId]: value,
	};
}

export function clearRepositorySyncMapEntry<T>(
	entries: Readonly<Record<string, T>>,
	repositoryId: RepositoryId,
): Record<string, T> {
	if (!(repositoryId in entries)) {
		return { ...entries };
	}
	const next: Record<string, T> = {};
	for (const [id, value] of Object.entries(entries)) {
		if (id !== repositoryId) {
			next[id] = value;
		}
	}
	return next;
}

export function pruneRepositorySyncMapEntries<T>(
	entries: Readonly<Record<string, T>>,
	openRepositoryIds: ReadonlySet<string>,
): Record<string, T> {
	const next: Record<string, T> = {};
	for (const [id, value] of Object.entries(entries)) {
		if (openRepositoryIds.has(id)) {
			next[id] = value;
		}
	}
	return next;
}

export const SyncStateMessage = UiSchema.TaggedEnum({
	ReceivedSyncEvent: { event: SyncEvent },
});
export type SyncStateMessage = typeof SyncStateMessage.Type;

const syncEventsStream = Stream.unwrap(
	Effect.gen(function* () {
		const ipc = yield* SyncIpc;
		return ipc.syncEvents.pipe(
			Stream.map((event) => SyncStateMessage.ReceivedSyncEvent({ event })),
		);
	}),
);

function applyStatusEvent(
	byRepository: Readonly<Record<string, RepositorySyncEntry>>,
	repositoryId: RepositoryId,
	status: AutoFetchState,
	revision: number,
): Record<string, RepositorySyncEntry> {
	const existing = byRepository[repositoryId] ?? DEFAULT_REPOSITORY_SYNC_STATE;
	if (revision <= existing.statusRevision) {
		return { ...byRepository };
	}
	return {
		...byRepository,
		[repositoryId]: {
			...existing,
			autoFetch: status,
			statusRevision: revision,
		},
	};
}

function applyTriggerEvent(
	byRepository: Readonly<Record<string, RepositorySyncEntry>>,
	repositoryId: RepositoryId,
	trigger: SyncTrigger,
	revision: number,
): Record<string, RepositorySyncEntry> {
	const existing = byRepository[repositoryId] ?? DEFAULT_REPOSITORY_SYNC_STATE;
	if (revision <= existing.triggerRevision) {
		return { ...byRepository };
	}
	return {
		...byRepository,
		[repositoryId]: {
			...existing,
			lastTrigger: trigger,
			triggerRevision: revision,
		},
	};
}

function applyPullTargetEvent(
	byRepository: Readonly<Record<string, RepositorySyncEntry>>,
	repositoryId: RepositoryId,
	target: PullTarget,
	revision: number,
): Record<string, RepositorySyncEntry> {
	const existing = byRepository[repositoryId] ?? DEFAULT_REPOSITORY_SYNC_STATE;
	if (revision <= existing.pullTargetRevision) {
		return { ...byRepository };
	}
	return {
		...byRepository,
		[repositoryId]: {
			...existing,
			pullTarget: target,
			pullTargetRevision: revision,
		},
	};
}

function applyPushTargetEvent(
	byRepository: Readonly<Record<string, RepositorySyncEntry>>,
	repositoryId: RepositoryId,
	target: PushTarget,
	revision: number,
): Record<string, RepositorySyncEntry> {
	const existing = byRepository[repositoryId] ?? DEFAULT_REPOSITORY_SYNC_STATE;
	if (revision <= existing.pushTargetRevision) {
		return { ...byRepository };
	}
	return {
		...byRepository,
		[repositoryId]: {
			...existing,
			pushTarget: target,
			pushTargetRevision: revision,
		},
	};
}

function removeRepositoryEntry(
	byRepository: Readonly<Record<string, RepositorySyncEntry>>,
	repositoryId: RepositoryId,
): Record<string, RepositorySyncEntry> {
	const next: Record<string, RepositorySyncEntry> = {};
	for (const [id, entry] of Object.entries(byRepository)) {
		if (id !== repositoryId) {
			next[id] = entry;
		}
	}
	return next;
}

const SyncStateModel = Schema.Struct({
	byRepository: Schema.Record(Schema.String, RepositorySyncEntrySchema),
	closedRepositoryIds: Schema.Array(Schema.String),
});

export const SyncStateProvider = Html.component({
	name: "SyncState",
	model: SyncStateModel,
	message: SyncStateMessage,
	shares: {
		key: SyncStateKey,
		value: ({ model }) => ({ byRepository: model.byRepository }),
		schema: SyncStateValue,
	},
	restore: false,
}).make({
	init: () => ({
		byRepository: EMPTY_SYNC_STATE.byRepository,
		closedRepositoryIds: [],
	}),
	update: {
		ReceivedSyncEvent: ($, { event }) =>
			SyncEvent.match(event, {
				AutoFetchStatus: ({ repositoryId, status, revision }) =>
					$.model.closedRepositoryIds.includes(repositoryId)
						? $.model
						: $.evolve({
								byRepository: applyStatusEvent(
									$.model.byRepository,
									repositoryId,
									status,
									revision,
								),
							}),
				SyncTriggered: ({ repositoryId, trigger, revision }) =>
					$.model.closedRepositoryIds.includes(repositoryId)
						? $.model
						: $.evolve({
								byRepository: applyTriggerEvent(
									$.model.byRepository,
									repositoryId,
									trigger,
									revision,
								),
							}),
				PullTargetUpdated: ({ repositoryId, target, revision }) =>
					$.model.closedRepositoryIds.includes(repositoryId)
						? $.model
						: $.evolve({
								byRepository: applyPullTargetEvent(
									$.model.byRepository,
									repositoryId,
									target,
									revision,
								),
							}),
				PushTargetUpdated: ({ repositoryId, target, revision }) =>
					$.model.closedRepositoryIds.includes(repositoryId)
						? $.model
						: $.evolve({
								byRepository: applyPushTargetEvent(
									$.model.byRepository,
									repositoryId,
									target,
									revision,
								),
							}),
				RepositoryClosed: ({ repositoryId }) => ({
					byRepository: removeRepositoryEntry(
						$.model.byRepository,
						repositoryId,
					),
					closedRepositoryIds: $.model.closedRepositoryIds.includes(
						repositoryId,
					)
						? $.model.closedRepositoryIds
						: [...$.model.closedRepositoryIds, repositoryId],
				}),
			}),
	},
	subscriptions: () => [Subscription.make("sync", syncEventsStream)],
});
