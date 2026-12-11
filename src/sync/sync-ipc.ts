import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { Context, Effect, Layer, Queue, Schema, Stream } from "effect";
import {
	type CommandError,
	type FetchResult,
	REPOSITORY_EVENTS,
	type RepositoryId,
} from "../ipc/bindings";
import {
	FetchResultSchema,
	isAutoFetchStatusEvent,
	isSyncTriggeredEvent,
	SyncEvent,
	toCommandError,
} from "./sync-ipc-schemas";

export interface SyncTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
	readonly listen: (
		event: string,
		handler: (payload: unknown) => void,
	) => Promise<() => void | Promise<void>>;
}

export interface SyncService {
	readonly fetchAll: (
		repositoryId: RepositoryId,
	) => Effect.Effect<FetchResult, CommandError>;
	readonly syncEvents: Stream.Stream<SyncEvent>;
}

export function makeSyncService(transport: SyncTransport): SyncService {
	function invokeAndDecode<
		S extends Schema.Top & { readonly DecodingServices: never },
	>(
		command: string,
		schema: S,
		fallbackMessage: string,
		args?: Record<string, unknown>,
	): Effect.Effect<S["Type"], CommandError> {
		return Effect.tryPromise({
			try: () => transport.invoke(command, args),
			catch: (cause) => toCommandError(cause, fallbackMessage),
		}).pipe(
			Effect.flatMap((raw) =>
				Effect.fromOption(Schema.decodeUnknownOption(schema)(raw)).pipe(
					Effect.mapError(() =>
						toCommandError(
							`Unexpected IPC response from \`${command}\`.`,
							fallbackMessage,
						),
					),
				),
			),
		);
	}

	function subscribeEvent<A>(
		event: string,
		accept: (payload: unknown) => A | null,
		queue: Queue.Enqueue<A>,
	) {
		return Effect.acquireRelease(
			Effect.tryPromise(() =>
				transport.listen(event, (payload) => {
					const mapped = accept(payload);
					if (mapped !== null) {
						Queue.offerUnsafe(queue, mapped);
					}
				}),
			).pipe(
				Effect.catch((error) =>
					Effect.logWarning("Failed to subscribe to sync event", {
						event,
						cause: error.cause,
					}).pipe(Effect.as(() => {})),
				),
			),
			(unlisten) =>
				Effect.tryPromise(() => Promise.resolve(unlisten())).pipe(
					Effect.catch((error) =>
						Effect.logWarning("Failed to unsubscribe from sync event", {
							event,
							cause: error.cause,
						}),
					),
				),
		);
	}

	const syncEvents = Stream.callback<SyncEvent>(
		Effect.fnUntraced(function* (queue) {
			yield* subscribeEvent(
				REPOSITORY_EVENTS.autoFetchStatus,
				(payload) =>
					isAutoFetchStatusEvent(payload)
						? SyncEvent.AutoFetchStatus(payload)
						: null,
				queue,
			);
			yield* subscribeEvent(
				REPOSITORY_EVENTS.syncTriggered,
				(payload) =>
					isSyncTriggeredEvent(payload)
						? SyncEvent.SyncTriggered(payload)
						: null,
				queue,
			);

			const [statuses, triggers] = yield* Effect.all([
				Effect.tryPromise(() =>
					transport.invoke("get_auto_fetch_statuses"),
				).pipe(Effect.orElseSucceed(() => [])),
				Effect.tryPromise(() =>
					transport.invoke("get_latest_sync_triggers"),
				).pipe(Effect.orElseSucceed(() => [])),
			]);

			if (Array.isArray(statuses)) {
				for (const item of statuses) {
					if (isAutoFetchStatusEvent(item)) {
						Queue.offerUnsafe(queue, SyncEvent.AutoFetchStatus(item));
					}
				}
			}
			if (Array.isArray(triggers)) {
				for (const item of triggers) {
					if (isSyncTriggeredEvent(item)) {
						Queue.offerUnsafe(queue, SyncEvent.SyncTriggered(item));
					}
				}
			}
		}),
	);

	return {
		fetchAll: (repositoryId) =>
			invokeAndDecode(
				"fetch_all",
				FetchResultSchema,
				"Failed to fetch remotes.",
				{ repositoryId },
			),
		syncEvents,
	};
}

export class SyncIpc extends Context.Service<SyncIpc, SyncService>()(
	"canopy/sync/SyncIpc",
) {
	static readonly layerTauri = Layer.succeed(
		SyncIpc,
		SyncIpc.of(
			makeSyncService({
				invoke: (command, args) => tauriInvoke(command, args),
				listen: (event, handler) =>
					tauriListen(event, (tauriEvent) => {
						handler(tauriEvent.payload);
					}),
			}),
		),
	);
}
