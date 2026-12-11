import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Stream } from "effect";
import {
	type CommandError,
	type PullResult,
	type PullTarget,
	type PushResult,
	type PushTarget,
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
		"invokes pull_current_branch and get_pull_target and preserves DivergentPullWithoutStrategy",
		() =>
			Effect.gen(function* () {
				const calls: Array<{
					command: string;
					args?: Record<string, unknown>;
				}> = [];
				const successResult: PullResult = {
					branch: "main",
					upstream: "origin/main",
					command: "git pull --rebase",
					strategy: "rebase",
					stoppedWithConflicts: false,
					operation: "none",
				};
				const divergentError: CommandError = {
					message: "Branch `main` and upstream `origin/main` have diverged.",
					output: "",
					command: "git pull",
					exitCode: null,
					failureClass: {
						kind: "DivergentPullWithoutStrategy",
						branch: "main",
						branchIdentity: "6d61696e",
						upstream: "origin/main",
						upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						ahead: 1,
						behind: 2,
					},
				};
				const pullTarget: PullTarget = {
					kind: "available",
					branch: "main",
					upstream: "origin/main",
				};

				const service = makeSyncService({
					invoke: (command, args) => {
						calls.push(args === undefined ? { command } : { command, args });
						if (command === "get_pull_target") {
							return Promise.resolve(pullTarget);
						}
						if (args?.["strategy"] === "default") {
							return Promise.reject(divergentError);
						}
						return Promise.resolve(successResult);
					},
					listen: () => Promise.resolve(() => {}),
				});

				const target = yield* service.getPullTarget("repo-1");
				expect(target).toEqual(pullTarget);

				const err = yield* service
					.pullCurrentBranch("repo-1", "default")
					.pipe(Effect.flip);
				expect(err).toEqual(divergentError);

				const pulled = yield* service.pullCurrentBranch(
					"repo-1",
					"rebase",
					"6d61696e",
					"6f726967696e:726566732f68656164732f6d61696e",
				);
				expect(pulled).toEqual(successResult);

				expect(calls).toEqual([
					{ command: "get_pull_target", args: { repositoryId: "repo-1" } },
					{
						command: "pull_current_branch",
						args: {
							repositoryId: "repo-1",
							strategy: "default",
							expectedBranchIdentity: null,
							expectedUpstreamIdentity: null,
							explicitTarget: null,
						},
					},
					{
						command: "pull_current_branch",
						args: {
							repositoryId: "repo-1",
							strategy: "rebase",
							expectedBranchIdentity: "6d61696e",
							expectedUpstreamIdentity:
								"6f726967696e:726566732f68656164732f6d61696e",
							explicitTarget: null,
						},
					},
				]);
			}),
	);

	it.effect(
		"hydrates auto-fetch statuses, triggers, and pull targets and refreshes on live events",
		() =>
			Effect.gen(function* () {
				const handlers = new Map<string, (payload: unknown) => void>();
				let unlistenCount = 0;

				const hydratedTrigger: SyncTriggeredEvent = {
					repositoryId: "repo-1",
					trigger: "tabOpen",
					revision: 1,
				};
				let getPullTargetCalls = 0;
				let getPushTargetCalls = 0;

				const service = makeSyncService({
					invoke: (command, args) => {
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
						if (command === "get_pull_targets") {
							return Promise.resolve([
								{
									repositoryId: "repo-1",
									target: {
										kind: "available",
										branch: "main",
										upstream: "origin/main",
									},
								},
							]);
						}
						if (command === "get_push_targets") {
							return Promise.resolve([
								{
									repositoryId: "repo-1",
									target: {
										kind: "upstream",
										branch: "main",
										branchIdentity: "6d61696e",
										remote: "origin",
										upstream: "origin/main",
										upstreamIdentity:
											"6f726967696e:726566732f68656164732f6d61696e",
									},
								},
							]);
						}
						if (
							command === "get_pull_target" &&
							args?.["repositoryId"] === "repo-1"
						) {
							getPullTargetCalls += 1;
							return Promise.resolve({
								kind: "noUpstream",
								branch: "feat/local",
							});
						}
						if (
							command === "get_push_target" &&
							args?.["repositoryId"] === "repo-1"
						) {
							getPushTargetCalls += 1;
							return Promise.resolve({
								kind: "singleRemote",
								branch: "feat/local",
								branchIdentity: "666561742f6c6f63616c",
								remote: "origin",
								remoteIdentity: "6f726967696e",
							});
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
					Stream.take(9),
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
				handlers.get(REPOSITORY_EVENTS.repositoryChanged)?.({
					repositoryId: "repo-1",
				});
				yield* Effect.promise(() => Promise.resolve());
				handlers.get(REPOSITORY_EVENTS.repositoryClosed)?.({
					repositoryId: "repo-1",
				});

				const collected = yield* Fiber.join(fiber);
				expect(getPullTargetCalls).toBe(1);
				expect(getPushTargetCalls).toBe(1);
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
					SyncEvent.PullTargetUpdated({
						repositoryId: "repo-1",
						target: {
							kind: "available",
							branch: "main",
							upstream: "origin/main",
						},
						revision: 1,
					}),
					SyncEvent.PushTargetUpdated({
						repositoryId: "repo-1",
						target: {
							kind: "upstream",
							branch: "main",
							branchIdentity: "6d61696e",
							remote: "origin",
							upstream: "origin/main",
							upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						},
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
					SyncEvent.PullTargetUpdated({
						repositoryId: "repo-1",
						target: { kind: "noUpstream", branch: "feat/local" },
						revision: 2,
					}),
					SyncEvent.PushTargetUpdated({
						repositoryId: "repo-1",
						target: {
							kind: "singleRemote",
							branch: "feat/local",
							branchIdentity: "666561742f6c6f63616c",
							remote: "origin",
							remoteIdentity: "6f726967696e",
						},
						revision: 2,
					}),
					SyncEvent.RepositoryClosed({
						repositoryId: "repo-1",
					}),
				]);
				expect(unlistenCount).toBe(5);
			}),
	);

	it.effect(
		"emits unavailable PullTargetUpdated when background get_pull_target refresh fails",
		() =>
			Effect.gen(function* () {
				const handlers = new Map<string, (payload: unknown) => void>();
				const targetError: CommandError = {
					message: "corrupt HEAD reference",
					output: "fatal: corrupt HEAD reference",
					command: "git symbolic-ref --quiet HEAD",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};

				const service = makeSyncService({
					invoke: (command) => {
						if (command === "get_pull_target") {
							return Promise.reject(targetError);
						}
						if (command === "get_push_target") {
							return Promise.reject(targetError);
						}
						return Promise.resolve([]);
					},
					listen: (event, handler) => {
						handlers.set(event, handler);
						return Promise.resolve(() => {});
					},
				});

				const fiber = yield* service.syncEvents.pipe(
					Stream.take(2),
					Stream.runCollect,
					Effect.forkChild,
				);

				yield* Effect.yieldNow;
				yield* Effect.yieldNow;

				handlers.get(REPOSITORY_EVENTS.repositoryChanged)?.({
					repositoryId: "repo-1",
				});

				const collected = yield* Fiber.join(fiber);
				expect(collected).toEqual([
					SyncEvent.PullTargetUpdated({
						repositoryId: "repo-1",
						target: { kind: "unavailable", error: targetError },
						revision: 1,
					}),
					SyncEvent.PushTargetUpdated({
						repositoryId: "repo-1",
						target: { kind: "unavailable", error: targetError },
						revision: 1,
					}),
				]);
			}),
	);

	it.effect(
		"invokes push_current_branch and get_push_target and preserves PushRejected",
		() =>
			Effect.gen(function* () {
				const pushTarget: PushTarget = {
					kind: "multipleRemotes",
					branch: "feat/push",
					branchIdentity: "666561742f70757368",
					remotes: [
						{ name: "origin", identity: "6f726967696e" },
						{ name: "fork", identity: "666f726b" },
					],
					defaultRemoteIdentity: "6f726967696e",
				};
				const pushResult: PushResult = {
					branch: "feat/push",
					remote: "origin",
					upstream: "origin/feat/push",
					command:
						"git push --set-upstream -- origin refs/heads/feat/push:refs/heads/feat/push",
					setUpstream: true,
					forcedWithLease: false,
				};
				const rejectedError: CommandError = {
					message:
						"Push of `main` to `origin` (`origin/main`) was rejected (1 local, 2 remote).",
					output:
						"!\trefs/heads/main:refs/heads/main\t[rejected] (non-fast-forward)",
					command: "git push -- origin refs/heads/main:refs/heads/main",
					exitCode: 1,
					failureClass: {
						kind: "PushRejected",
						branch: "main",
						branchIdentity: "6d61696e",
						expectedLocalOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
						remote: "origin",
						remoteIdentity: "6f726967696e",
						expectedPushEndpointIdentity: "2f746d702f6f726967696e2e676974",
						upstream: "origin/main",
						upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						dstRefIdentity: "726566732f68656164732f6d61696e",
						expectedRemoteOid: "1111111111111111111111111111111111111111",
						ahead: 1,
						behind: 2,
						canPull: true,
						canForceWithLease: true,
						setUpstream: false,
					},
				};

				const service = makeSyncService({
					invoke: (command, args) => {
						if (command === "get_push_target") {
							return Promise.resolve(pushTarget);
						}
						if (command === "push_current_branch") {
							const mode = args?.["mode"];
							if (
								typeof mode === "object" &&
								mode !== null &&
								"kind" in mode &&
								mode.kind === "default"
							) {
								return Promise.reject(rejectedError);
							}
							return Promise.resolve(pushResult);
						}
						return Promise.resolve([]);
					},
					listen: () => Promise.resolve(() => {}),
				});

				expect(yield* service.getPushTarget("repo-1")).toEqual(pushTarget);
				expect(
					yield* service
						.pushCurrentBranch("repo-1", {
							kind: "default",
							expectedBranchIdentity: "6d61696e",
							expectedUpstreamIdentity:
								"6f726967696e:726566732f68656164732f6d61696e",
							expectedRemoteIdentity: null,
						})
						.pipe(Effect.flip),
				).toEqual(rejectedError);
				expect(
					yield* service.pushCurrentBranch("repo-1", {
						kind: "setUpstream",
						remoteIdentity: "6f726967696e",
						expectedBranchIdentity: "666561742f70757368",
					}),
				).toEqual(pushResult);
			}),
	);
});
