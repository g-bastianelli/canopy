import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Logger, Scope, Stream } from "effect";
import {
	type CommandError,
	MENU_EVENTS,
	REPOSITORY_EVENTS,
	type TabsSnapshot,
} from "../ipc/bindings";
import {
	makeRepositoryTabsService,
	OperationLifecycleEvent,
	type RepositoryTabsTransport,
	toCommandError,
} from "./tabs-ipc";

function makeFakeTransport(options?: {
	readonly onInvoke?: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
	readonly onListen?: (
		event: string,
		handler: (payload: unknown) => void,
	) => Promise<() => void>;
	readonly onPickDirectory?: () => Promise<string | null>;
	readonly onSubscribed?: (event: string) => void;
}) {
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	const calls: Array<{
		readonly command: string;
		readonly args: Record<string, unknown> | undefined;
	}> = [];
	let unlistenCount = 0;

	const transport: RepositoryTabsTransport = {
		invoke: async (command, args) => {
			calls.push({ command, args });
			if (options?.onInvoke) {
				return options.onInvoke(command, args);
			}
			return null;
		},
		listen: async (event, handler) => {
			if (options?.onListen) {
				return options.onListen(event, handler);
			}
			const set = listeners.get(event) ?? new Set<(payload: unknown) => void>();
			set.add(handler);
			listeners.set(event, set);
			options?.onSubscribed?.(event);
			return () => {
				unlistenCount += 1;
				set.delete(handler);
			};
		},
		pickDirectory: async () =>
			options?.onPickDirectory ? options.onPickDirectory() : null,
	};

	function emit(event: string, payload: unknown): void {
		const set = listeners.get(event);
		if (!set) return;
		for (const handler of set) {
			handler(payload);
		}
	}

	return {
		transport,
		calls,
		emit,
		getUnlistenCount: () => unlistenCount,
	};
}

describe("makeRepositoryTabsService", () => {
	it.effect("decodes typed snapshots and passes tab commands cleanly", () =>
		Effect.gen(function* () {
			const snapshot: TabsSnapshot = {
				tabs: [
					{
						status: "open",
						id: "tab-1",
						repository: { id: "repo-1", name: "canopy" },
					},
				],
				activeTabId: "tab-1",
				revision: 1,
			};
			const fake = makeFakeTransport({
				onInvoke: async (command) => {
					if (command === "get_executables") {
						return {
							git: "/opt/homebrew/bin/git",
							gh: null,
							paradev: null,
							pathSource: "loginShell",
						};
					}
					if (command === "get_selection_session") {
						return 7;
					}
					return snapshot;
				},
				onPickDirectory: async () => "/tmp/canopy",
			});
			const service = makeRepositoryTabsService(fake.transport);

			const env = yield* service.getExecutables;
			expect(env.git).toBe("/opt/homebrew/bin/git");

			expect(yield* service.pickFolder).toBe("/tmp/canopy");
			expect(yield* service.restoreTabs).toEqual(snapshot);
			expect(yield* service.openTab("/tmp/canopy")).toEqual(snapshot);
			expect(yield* service.setActiveTab("tab-1", 2)).toEqual(snapshot);
			expect(yield* service.closeTab("tab-1", "tab-1", 2)).toEqual(snapshot);

			expect(fake.calls).toEqual([
				{ command: "get_executables", args: undefined },
				{ command: "get_selection_session", args: undefined },
				{ command: "restore_tabs", args: undefined },
				{ command: "open_tab", args: { path: "/tmp/canopy" } },
				{
					command: "set_active_tab",
					args: {
						tabId: "tab-1",
						selectionRevision: 2,
						selectionSession: 7,
					},
				},
				{
					command: "close_tab",
					args: {
						tabId: "tab-1",
						activeTabId: "tab-1",
						selectionRevision: 2,
						selectionSession: 7,
					},
				},
			]);
		}),
	);

	it.effect(
		"preserves serialized backend CommandError on invoke rejection",
		() =>
			Effect.gen(function* () {
				const backendError: CommandError = {
					message: "`/tmp/plain` is not inside a git working copy.",
					output: "fatal: not a git repository",
					command: "git rev-parse --show-toplevel",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const fake = makeFakeTransport({
					onInvoke: () => Promise.reject(backendError),
				});
				const service = makeRepositoryTabsService(fake.transport);

				const exit = yield* Effect.exit(service.openTab("/tmp/plain"));
				expect(exit).toEqual(Exit.fail(backendError));
			}),
	);

	it.effect(
		"rejects invalid selection session IDs before calling restore_tabs",
		() =>
			Effect.gen(function* () {
				for (const invalid of [0, 1.5, "7", null]) {
					const fake = makeFakeTransport({
						onInvoke: async () => invalid,
					});
					const service = makeRepositoryTabsService(fake.transport);
					const exit = yield* Effect.exit(service.restoreTabs);
					expect(Exit.isFailure(exit)).toBe(true);
					expect(fake.calls).toEqual([
						{ command: "get_selection_session", args: undefined },
					]);
				}
			}),
	);

	it.effect(
		"delivers menu and operation events and unlistens on scope close",
		() =>
			Effect.gen(function* () {
				const subscribedEvents = new Set<string>();
				const allSubscribed = yield* Deferred.make<void>();
				const fake = makeFakeTransport({
					onSubscribed: (event) => {
						subscribedEvents.add(event);
						if (subscribedEvents.size === 4) {
							Deferred.doneUnsafe(allSubscribed, Exit.void);
						}
					},
				});
				const service = makeRepositoryTabsService(fake.transport);
				const scope = yield* Scope.make();

				const menuFiber = yield* service.menuActions.pipe(
					Stream.take(2),
					Stream.runCollect,
					Effect.forkIn(scope),
				);
				const opFiber = yield* service.operationEvents.pipe(
					Stream.take(2),
					Stream.runCollect,
					Effect.forkIn(scope),
				);

				yield* Deferred.await(allSubscribed);

				fake.emit(MENU_EVENTS.openRepository, null);
				fake.emit(MENU_EVENTS.closeTab, null);
				fake.emit(REPOSITORY_EVENTS.operationStarted, {
					repositoryId: "repo-1",
					operation: "fetch",
					revision: 1,
				});
				fake.emit(REPOSITORY_EVENTS.operationFinished, {
					repositoryId: "repo-1",
					operation: "fetch",
					succeeded: true,
					revision: 2,
				});

				expect(yield* Fiber.join(menuFiber)).toEqual([
					"openRepository",
					"closeTab",
				]);
				expect(yield* Fiber.join(opFiber)).toEqual([
					OperationLifecycleEvent.Started({
						repositoryId: "repo-1",
						operation: "fetch",
						revision: 1,
					}),
					OperationLifecycleEvent.Finished({
						repositoryId: "repo-1",
						operation: "fetch",
						succeeded: true,
						revision: 2,
					}),
				]);

				yield* Scope.close(scope, Exit.void);
				expect(fake.getUnlistenCount()).toBe(4);
			}),
	);

	it.effect(
		"bootstraps already-running operations from get_running_operations on subscribe",
		() =>
			Effect.gen(function* () {
				const fake = makeFakeTransport({
					onInvoke: async (command) =>
						command === "get_running_operations"
							? [{ repositoryId: "repo-2", operation: "commit", revision: 3 }]
							: [],
				});
				const service = makeRepositoryTabsService(fake.transport);
				const events = yield* service.operationEvents.pipe(
					Stream.take(1),
					Stream.runCollect,
				);
				expect(events).toEqual([
					OperationLifecycleEvent.Started({
						repositoryId: "repo-2",
						operation: "commit",
						revision: 3,
					}),
				]);
			}),
	);

	it.effect(
		"logs warnings when event subscription fails without crashing",
		() =>
			Effect.gen(function* () {
				const warnings: Array<unknown> = [];
				const logged = yield* Deferred.make<void>();
				const logger = Logger.make(({ message }) => {
					warnings.push(message);
					Deferred.doneUnsafe(logged, Exit.void);
				});

				const fake = makeFakeTransport({
					onListen: () => Promise.reject(new Error("tauri bridge unavailable")),
				});
				const service = makeRepositoryTabsService(fake.transport);
				const scope = yield* Scope.make();

				yield* service.menuActions.pipe(
					Stream.runDrain,
					Effect.provide(Logger.layer([logger])),
					Effect.forkIn(scope),
				);

				yield* Deferred.await(logged);
				yield* Scope.close(scope, Exit.void);

				expect(String(warnings[0])).toContain(
					"Failed to subscribe to repository shell event",
				);
			}),
	);

	it.effect(
		"awaits async unlisten cleanup when closing an event stream scope",
		() =>
			Effect.gen(function* () {
				let cleanupSettled = false;
				const fake = makeFakeTransport({
					onListen: async () => () =>
						new Promise<void>((resolve) => {
							setTimeout(() => {
								cleanupSettled = true;
								resolve();
							}, 10);
						}),
				});
				const service = makeRepositoryTabsService(fake.transport);
				const scope = yield* Scope.make();

				yield* service.menuActions.pipe(Stream.runDrain, Effect.forkIn(scope));
				yield* Effect.yieldNow;
				yield* Scope.close(scope, Exit.void);

				expect(cleanupSettled).toBe(true);
			}),
	);

	it.effect(
		"subscribes to finished before started so an in-between finished op never orphans as running",
		() =>
			Effect.gen(function* () {
				const startHandlers: Array<(payload: unknown) => void> = [];
				const registeredEvents: Array<string> = [];
				const hydrated = yield* Deferred.make<void>();
				const fake = makeFakeTransport({
					onListen: async (event, handler) => {
						registeredEvents.push(event);
						if (event === REPOSITORY_EVENTS.operationFinished) {
							// Simulate an operation that starts and finishes before the
							// started listener is registered.
							handler({
								repositoryId: "repo-1",
								operation: "fetch",
								succeeded: true,
								revision: 2,
							});
						}
						if (event === REPOSITORY_EVENTS.operationStarted) {
							startHandlers.push(handler);
						}
						return () => {
							if (event === REPOSITORY_EVENTS.operationStarted) {
								startHandlers.length = 0;
							}
						};
					},
					onInvoke: async (command) => {
						if (command === "get_running_operations") {
							Deferred.doneUnsafe(hydrated, Exit.void);
							return [];
						}
						return null;
					},
				});
				const service = makeRepositoryTabsService(fake.transport);
				const scope = yield* Scope.make();
				const fiber = yield* service.operationEvents.pipe(
					Stream.take(2),
					Stream.runCollect,
					Effect.forkIn(scope),
				);

				yield* Deferred.await(hydrated);
				expect(registeredEvents).toEqual([
					REPOSITORY_EVENTS.operationFinished,
					REPOSITORY_EVENTS.operationStarted,
				]);
				expect(startHandlers).toHaveLength(1);
				startHandlers[0]?.({
					repositoryId: "repo-2",
					operation: "pull",
					revision: 1,
				});

				const events = yield* Fiber.join(fiber);
				yield* Scope.close(scope, Exit.void);
				expect(startHandlers).toHaveLength(0);
				expect(events).toEqual([
					OperationLifecycleEvent.Finished({
						repositoryId: "repo-1",
						operation: "fetch",
						succeeded: true,
						revision: 2,
					}),
					OperationLifecycleEvent.Started({
						repositoryId: "repo-2",
						operation: "pull",
						revision: 1,
					}),
				]);
			}),
	);

	it.effect(
		"retries selection session on open/switch after startup failure and keeps plain close distinct",
		() =>
			Effect.gen(function* () {
				const snapshot: TabsSnapshot = {
					tabs: [
						{
							status: "open",
							id: "tab-1",
							repository: { id: "repo-1", name: "canopy" },
						},
					],
					activeTabId: "tab-1",
					revision: 1,
				};
				let sessionCalls = 0;
				const fake = makeFakeTransport({
					onInvoke: async (command) => {
						if (command === "get_selection_session") {
							sessionCalls += 1;
							if (sessionCalls <= 3) {
								throw new Error("Transient startup error");
							}
							return 11;
						}
						return snapshot;
					},
				});
				const service = makeRepositoryTabsService(fake.transport);

				const restoreExit = yield* Effect.exit(service.restoreTabs);
				expect(Exit.isFailure(restoreExit)).toBe(true);

				// A plain close without a pending selection hint stays distinct and works
				// without sending a selection revision or fabricated session.
				expect(yield* service.closeTab("tab-1", null, null)).toEqual(snapshot);

				// Open Repository proceeds even when get_selection_session is still failing.
				expect(yield* service.openTab("/tmp/canopy")).toEqual(snapshot);
				// A hinted close falls back to an unhinted close if get_selection_session fails.
				expect(yield* service.closeTab("tab-1", "tab-2", 5)).toEqual(snapshot);
				// Revision-bearing switches acquire the session before sending revisions.
				expect(yield* service.setActiveTab("tab-1", 2)).toEqual(snapshot);
				expect(yield* service.closeTab("tab-1", "tab-1", 3)).toEqual(snapshot);

				expect(fake.calls).toEqual([
					{ command: "get_selection_session", args: undefined },
					{
						command: "close_tab",
						args: {
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
							selectionSession: null,
						},
					},
					{ command: "get_selection_session", args: undefined },
					{ command: "open_tab", args: { path: "/tmp/canopy" } },
					{ command: "get_selection_session", args: undefined },
					{
						command: "close_tab",
						args: {
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
							selectionSession: null,
						},
					},
					{ command: "get_selection_session", args: undefined },
					{
						command: "set_active_tab",
						args: {
							tabId: "tab-1",
							selectionRevision: 2,
							selectionSession: 11,
						},
					},
					{
						command: "close_tab",
						args: {
							tabId: "tab-1",
							activeTabId: "tab-1",
							selectionRevision: 3,
							selectionSession: 11,
						},
					},
				]);
			}),
	);

	it("wraps non-CommandError failures cleanly", () => {
		expect(toCommandError(new Error("Permission denied"), "Fallback")).toEqual({
			message: "Permission denied",
			output: "Permission denied",
			command: null,
			exitCode: null,
			failureClass: { kind: "Other" },
		});
	});
});
