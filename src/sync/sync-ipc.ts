import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { Context, Effect, Layer, Queue, Schema, Stream } from "effect";
import {
	type CommandError,
	type FetchResult,
	type PullResult,
	type PullStrategy,
	type PullTarget,
	REPOSITORY_EVENTS,
	type RepositoryId,
} from "../ipc/bindings";
import {
	extractRepositoryIdEvent,
	FetchResultSchema,
	isAutoFetchStatusEvent,
	isPullTarget,
	isRepositoryClosedEvent,
	isRepositoryPullTarget,
	isSyncTriggeredEvent,
	PullResultSchema,
	PullTargetSchema,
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
	readonly pullCurrentBranch: (
		repositoryId: RepositoryId,
		strategy: PullStrategy,
		expectedBranchIdentity?: string | null,
		expectedUpstreamIdentity?: string | null,
	) => Effect.Effect<PullResult, CommandError>;
	readonly getPullTarget: (
		repositoryId: RepositoryId,
	) => Effect.Effect<PullTarget, CommandError>;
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
			let disposed = false;
			let pullTargetSeq = 0;
			const latestScheduledPerRepo = new Map<string, number>();

			yield* Effect.acquireRelease(Effect.void, () =>
				Effect.sync(() => {
					disposed = true;
				}),
			);

			async function refreshPullTarget(repositoryId: string, seq: number) {
				try {
					const raw = await transport.invoke("get_pull_target", {
						repositoryId,
					});
					if (!disposed && isPullTarget(raw)) {
						Queue.offerUnsafe(
							queue,
							SyncEvent.PullTargetUpdated({
								repositoryId,
								target: raw,
								revision: seq,
							}),
						);
					}
				} catch (error) {
					if (!disposed) {
						Queue.offerUnsafe(
							queue,
							SyncEvent.PullTargetUpdated({
								repositoryId,
								target: {
									kind: "unavailable",
									error: toCommandError(error, "Failed to read pull target."),
								},
								revision: seq,
							}),
						);
					}
				}
			}

			function schedulePullTargetRefresh(repositoryId: string) {
				pullTargetSeq += 1;
				const seq = pullTargetSeq;
				latestScheduledPerRepo.set(repositoryId, seq);
				void refreshPullTarget(repositoryId, seq);
			}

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
				(payload) => {
					if (!isSyncTriggeredEvent(payload)) {
						return null;
					}
					if (payload.trigger === "tabOpen") {
						schedulePullTargetRefresh(payload.repositoryId);
					}
					return SyncEvent.SyncTriggered(payload);
				},
				queue,
			);
			yield* subscribeEvent(
				REPOSITORY_EVENTS.repositoryChanged,
				(payload) => {
					const repositoryId = extractRepositoryIdEvent(payload);
					if (repositoryId !== null) {
						schedulePullTargetRefresh(repositoryId);
					}
					return null;
				},
				queue,
			);
			yield* subscribeEvent(
				REPOSITORY_EVENTS.operationFinished,
				(payload) => {
					const repositoryId = extractRepositoryIdEvent(payload);
					if (repositoryId !== null) {
						schedulePullTargetRefresh(repositoryId);
					}
					return null;
				},
				queue,
			);
			yield* subscribeEvent(
				REPOSITORY_EVENTS.repositoryClosed,
				(payload) =>
					isRepositoryClosedEvent(payload)
						? SyncEvent.RepositoryClosed(payload)
						: null,
				queue,
			);

			const [statuses, triggers, pullTargets] = yield* Effect.all([
				Effect.tryPromise(() =>
					transport.invoke("get_auto_fetch_statuses"),
				).pipe(Effect.orElseSucceed(() => [])),
				Effect.tryPromise(() =>
					transport.invoke("get_latest_sync_triggers"),
				).pipe(Effect.orElseSucceed(() => [])),
				Effect.tryPromise(() => transport.invoke("get_pull_targets")).pipe(
					Effect.orElseSucceed(() => []),
				),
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
			if (Array.isArray(pullTargets)) {
				for (const item of pullTargets) {
					if (
						isRepositoryPullTarget(item) &&
						!latestScheduledPerRepo.has(item.repositoryId)
					) {
						pullTargetSeq += 1;
						latestScheduledPerRepo.set(item.repositoryId, pullTargetSeq);
						Queue.offerUnsafe(
							queue,
							SyncEvent.PullTargetUpdated({
								repositoryId: item.repositoryId,
								target: item.target,
								revision: pullTargetSeq,
							}),
						);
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
		pullCurrentBranch: (
			repositoryId,
			strategy,
			expectedBranchIdentity = null,
			expectedUpstreamIdentity = null,
		) =>
			invokeAndDecode(
				"pull_current_branch",
				PullResultSchema,
				"Failed to pull current branch.",
				{
					repositoryId,
					strategy,
					expectedBranchIdentity,
					expectedUpstreamIdentity,
				},
			),
		getPullTarget: (repositoryId) =>
			invokeAndDecode(
				"get_pull_target",
				PullTargetSchema,
				"Failed to read pull target.",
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
