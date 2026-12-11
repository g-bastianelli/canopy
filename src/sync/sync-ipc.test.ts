import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Stream } from "effect";
import {
	type CommandError,
	REPOSITORY_EVENTS,
	type SyncTriggeredEvent,
} from "../ipc/bindings";
import { makeSyncService } from "./sync-ipc";
import { SyncEvent } from "./sync-ipc-schemas";

describe("SyncIpc", () => {
	it.effect("invokes fetch_all and preserves typed CommandError failures", () =>
		Effect.gen(function* () {
			const calls: Array<{ command: string; args?: Record<string, unknown> }> =
				[];
			const failure: CommandError = {
				message: "fatal: could not read from remote repository",
				output: "fatal: could not read from remote repository",
				command: "git fetch --all --prune",
				exitCode: 128,
				failureClass: { kind: "Other" },
			};

			const service = makeSyncService({
				invoke: (command, args) => {
					calls.push(args === undefined ? { command } : { command, args });
					if (args?.["repositoryId"] === "repo-fail") {
						return Promise.reject(failure);
					}
					return Promise.resolve({ command: "git fetch --all --prune" });
				},
				listen: () => Promise.resolve(() => {}),
			});

			const result = yield* service.fetchAll("repo-1");
			expect(result).toEqual({ command: "git fetch --all --prune" });

			const err = yield* service.fetchAll("repo-fail").pipe(Effect.flip);
			expect(err).toEqual(failure);
			expect(calls).toEqual([
				{ command: "fetch_all", args: { repositoryId: "repo-1" } },
				{ command: "fetch_all", args: { repositoryId: "repo-fail" } },
			]);
		}),
	);

	it.effect(
		"hydrates auto-fetch statuses and sync triggers and streams live events",
		() =>
			Effect.gen(function* () {
				const handlers = new Map<string, (payload: unknown) => void>();
				let unlistenCount = 0;

				const hydratedTrigger: SyncTriggeredEvent = {
					repositoryId: "repo-1",
					trigger: "tabOpen",
					revision: 1,
				};

				const service = makeSyncService({
					invoke: (command) => {
						if (command === "get_auto_fetch_statuses") {
							return Promise.resolve([
								{
									repositoryId: "repo-1",
									status: { state: "running" },
									revision: 2,
								},
							]);
						}
						if (command === "get_latest_sync_triggers") {
							return Promise.resolve([hydratedTrigger]);
						}
						return Promise.resolve([]);
					},
					listen: (event, handler) => {
						handlers.set(event, handler);
						return Promise.resolve(() => {
							unlistenCount += 1;
						});
					},
				});

				const fiber = yield* service.syncEvents.pipe(
					Stream.take(4),
					Stream.runCollect,
					Effect.forkChild,
				);

				yield* Effect.yieldNow;
				yield* Effect.yieldNow;

				handlers.get(REPOSITORY_EVENTS.autoFetchStatus)?.({
					repositoryId: "repo-1",
					status: { state: "idle" },
					revision: 3,
				});
				handlers.get(REPOSITORY_EVENTS.syncTriggered)?.({
					repositoryId: "repo-1",
					trigger: "autoFetch",
					revision: 4,
				});

				const collected = yield* Fiber.join(fiber);
				expect(collected).toEqual([
					SyncEvent.AutoFetchStatus({
						repositoryId: "repo-1",
						status: { state: "running" },
						revision: 2,
					}),
					SyncEvent.SyncTriggered({
						repositoryId: "repo-1",
						trigger: "tabOpen",
						revision: 1,
					}),
					SyncEvent.AutoFetchStatus({
						repositoryId: "repo-1",
						status: { state: "idle" },
						revision: 3,
					}),
					SyncEvent.SyncTriggered({
						repositoryId: "repo-1",
						trigger: "autoFetch",
						revision: 4,
					}),
				]);
				expect(unlistenCount).toBe(2);
			}),
	);
});
