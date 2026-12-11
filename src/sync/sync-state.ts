import { Effect, Schema, Stream } from "effect";
import { Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type {
	AutoFetchState,
	CommandError,
	RepositoryId,
	SyncTrigger,
} from "../ipc/bindings";
import { SyncIpc } from "./sync-ipc";
import {
	AutoFetchStateSchema,
	SyncEvent,
	SyncTriggerSchema,
} from "./sync-ipc-schemas";

const RepositorySyncEntrySchema = Schema.Struct({
	autoFetch: AutoFetchStateSchema,
	lastTrigger: Schema.NullOr(SyncTriggerSchema),
	statusRevision: Schema.Finite,
	triggerRevision: Schema.Finite,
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
	statusRevision: 0,
	triggerRevision: 0,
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

export function setRepositoryFetchError(
	errors: Readonly<Record<string, CommandError>>,
	repositoryId: RepositoryId,
	error: CommandError,
): Record<string, CommandError> {
	return {
		...errors,
		[repositoryId]: error,
	};
}

export function clearRepositoryFetchError(
	errors: Readonly<Record<string, CommandError>>,
	repositoryId: RepositoryId,
): Record<string, CommandError> {
	if (!(repositoryId in errors)) {
		return { ...errors };
	}
	const next: Record<string, CommandError> = {};
	for (const [id, value] of Object.entries(errors)) {
		if (id !== repositoryId) {
			next[id] = value;
		}
	}
	return next;
}

export function pruneRepositoryFetchErrors(
	errors: Readonly<Record<string, CommandError>>,
	openRepositoryIds: ReadonlySet<string>,
): Record<string, CommandError> {
	const next: Record<string, CommandError> = {};
	for (const [id, value] of Object.entries(errors)) {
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

export const SyncStateProvider = Html.component({
	name: "SyncState",
	model: SyncStateValue,
	message: SyncStateMessage,
	shares: {
		key: SyncStateKey,
		value: ({ model }) => model,
		schema: SyncStateValue,
	},
	restore: false,
}).make({
	init: () => EMPTY_SYNC_STATE,
	update: {
		ReceivedSyncEvent: ($, { event }) =>
			SyncEvent.match(event, {
				AutoFetchStatus: ({ repositoryId, status, revision }) => ({
					byRepository: applyStatusEvent(
						$.model.byRepository,
						repositoryId,
						status,
						revision,
					),
				}),
				SyncTriggered: ({ repositoryId, trigger, revision }) => ({
					byRepository: applyTriggerEvent(
						$.model.byRepository,
						repositoryId,
						trigger,
						revision,
					),
				}),
			}),
	},
	subscriptions: () => [Subscription.make("sync", syncEventsStream)],
});
