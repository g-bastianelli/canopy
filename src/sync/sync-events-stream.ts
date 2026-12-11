import { Effect, Queue, Stream } from "effect";
import { REPOSITORY_EVENTS } from "../ipc/bindings";
import {
	extractRepositoryIdEvent,
	isAutoFetchStatusEvent,
	isPullTarget,
	isPushTarget,
	isRepositoryClosedEvent,
	isRepositoryPullTarget,
	isRepositoryPushTarget,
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

function subscribeEvent<A>(
	transport: SyncTransport,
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

export function makeSyncEventsStream(
	transport: SyncTransport,
): Stream.Stream<SyncEvent> {
	return Stream.callback<SyncEvent>(
		Effect.fnUntraced(function* (queue) {
			let disposed = false;
			let pullTargetSeq = 0;
			let pushTargetSeq = 0;
			const latestScheduledPullPerRepo = new Map<string, number>();
			const latestScheduledPushPerRepo = new Map<string, number>();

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

			async function refreshPushTarget(repositoryId: string, seq: number) {
				try {
					const raw = await transport.invoke("get_push_target", {
						repositoryId,
					});
					if (!disposed && isPushTarget(raw)) {
						Queue.offerUnsafe(
							queue,
							SyncEvent.PushTargetUpdated({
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
							SyncEvent.PushTargetUpdated({
								repositoryId,
								target: {
									kind: "unavailable",
									error: toCommandError(error, "Failed to read push target."),
								},
								revision: seq,
							}),
						);
					}
				}
			}

			function scheduleTargetsRefresh(repositoryId: string) {
				pullTargetSeq += 1;
				const pullSeq = pullTargetSeq;
				latestScheduledPullPerRepo.set(repositoryId, pullSeq);
				void refreshPullTarget(repositoryId, pullSeq);

				pushTargetSeq += 1;
				const pushSeq = pushTargetSeq;
				latestScheduledPushPerRepo.set(repositoryId, pushSeq);
				void refreshPushTarget(repositoryId, pushSeq);
			}

			yield* subscribeEvent(
				transport,
				REPOSITORY_EVENTS.autoFetchStatus,
				(payload) =>
					isAutoFetchStatusEvent(payload)
						? SyncEvent.AutoFetchStatus(payload)
						: null,
				queue,
			);
			yield* subscribeEvent(
				transport,
				REPOSITORY_EVENTS.syncTriggered,
				(payload) => {
					if (!isSyncTriggeredEvent(payload)) {
						return null;
					}
					if (payload.trigger === "tabOpen") {
						scheduleTargetsRefresh(payload.repositoryId);
					}
					return SyncEvent.SyncTriggered(payload);
				},
				queue,
			);
			yield* subscribeEvent(
				transport,
				REPOSITORY_EVENTS.repositoryChanged,
				(payload) => {
					const repositoryId = extractRepositoryIdEvent(payload);
					if (repositoryId !== null) {
						scheduleTargetsRefresh(repositoryId);
					}
					return null;
				},
				queue,
			);
			yield* subscribeEvent(
				transport,
				REPOSITORY_EVENTS.operationFinished,
				(payload) => {
					const repositoryId = extractRepositoryIdEvent(payload);
					if (repositoryId !== null) {
						scheduleTargetsRefresh(repositoryId);
					}
					return null;
				},
				queue,
			);
			yield* subscribeEvent(
				transport,
				REPOSITORY_EVENTS.repositoryClosed,
				(payload) =>
					isRepositoryClosedEvent(payload)
						? SyncEvent.RepositoryClosed(payload)
						: null,
				queue,
			);

			const [statuses, triggers, pullTargets, pushTargets] = yield* Effect.all([
				Effect.tryPromise(() =>
					transport.invoke("get_auto_fetch_statuses"),
				).pipe(Effect.orElseSucceed(() => [])),
				Effect.tryPromise(() =>
					transport.invoke("get_latest_sync_triggers"),
				).pipe(Effect.orElseSucceed(() => [])),
				Effect.tryPromise(() => transport.invoke("get_pull_targets")).pipe(
					Effect.orElseSucceed(() => []),
				),
				Effect.tryPromise(() => transport.invoke("get_push_targets")).pipe(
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
						!latestScheduledPullPerRepo.has(item.repositoryId)
					) {
						pullTargetSeq += 1;
						latestScheduledPullPerRepo.set(item.repositoryId, pullTargetSeq);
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
			if (Array.isArray(pushTargets)) {
				for (const item of pushTargets) {
					if (
						isRepositoryPushTarget(item) &&
						!latestScheduledPushPerRepo.has(item.repositoryId)
					) {
						pushTargetSeq += 1;
						latestScheduledPushPerRepo.set(item.repositoryId, pushTargetSeq);
						Queue.offerUnsafe(
							queue,
							SyncEvent.PushTargetUpdated({
								repositoryId: item.repositoryId,
								target: item.target,
								revision: pushTargetSeq,
							}),
						);
					}
				}
			}
		}),
	);
}
