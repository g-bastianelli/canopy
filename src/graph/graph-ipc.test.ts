import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Logger, Scope, Stream } from "effect";
import {
	type CommandError,
	type GraphSnapshot,
	type HistoryPage,
	REPOSITORY_EVENTS,
} from "../ipc/bindings";
import { type GraphTransport, makeGraphService } from "./graph-ipc";

const sampleSnapshot: GraphSnapshot = {
	refs: {
		head: {
			kind: "branch",
			name: "main",
			refName: "refs/heads/main",
			commit: "1111111111111111111111111111111111111111",
			isLossyName: false,
		},
		localBranches: [
			{
				name: "main",
				refName: "refs/heads/main",
				target: "1111111111111111111111111111111111111111",
				upstream: null,
				isLossyName: false,
			},
		],
		remoteBranches: [],
		tags: [],
	},
	worktrees: [],
	stashes: [],
	history: {
		commits: [
			{
				hash: "1111111111111111111111111111111111111111",
				parents: [],
				authorName: "Ada Lovelace",
				authorEmail: "ada@example.com",
				authorTimestamp: 1_733_600_000,
				subject: "Initial commit",
			},
		],
		offset: 0,
		pageSize: 5000,
		hasMore: false,
		nextOffset: null,
	},
};

const samplePage: HistoryPage = {
	commits: [
		{
			hash: "2222222222222222222222222222222222222222",
			parents: [],
			authorName: "Grace Hopper",
			authorEmail: "grace@example.com",
			authorTimestamp: 1_733_500_000,
			subject: "Older commit",
		},
	],
	offset: 5000,
	pageSize: 5000,
	hasMore: false,
	nextOffset: null,
};

function makeFakeGraphTransport(options?: {
	readonly onInvoke?: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
	readonly onListen?: (
		event: string,
		handler: (payload: unknown) => void,
	) => Promise<() => void | Promise<void>>;
	readonly onSubscribed?: (event: string) => void;
}) {
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	const calls: Array<{ command: string; args: unknown }> = [];
	let unlistenCount = 0;

	const transport: GraphTransport = {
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

describe("makeGraphService", () => {
	it.effect("invokes graph IPC commands and decodes valid payloads", () =>
		Effect.gen(function* () {
			const fake = makeFakeGraphTransport({
				onInvoke: async (command) => {
					if (command === "get_graph_snapshot") return sampleSnapshot;
					if (command === "get_graph_history_page") return samplePage;
					throw new Error(`Unexpected command: ${command}`);
				},
			});
			const service = makeGraphService(fake.transport);

			const snapshot = yield* service.getGraphSnapshot("repo-1");
			const page = yield* service.getGraphHistoryPage("repo-1", 5000, 100);

			expect(snapshot).toEqual(sampleSnapshot);
			expect(page).toEqual(samplePage);
			expect(fake.calls).toEqual([
				{
					command: "get_graph_snapshot",
					args: { repositoryId: "repo-1", pageSize: null },
				},
				{
					command: "get_graph_history_page",
					args: { repositoryId: "repo-1", offset: 5000, pageSize: 100 },
				},
			]);
		}),
	);

	it.effect("rejects malformed graph payloads with CommandError", () =>
		Effect.gen(function* () {
			const fake = makeFakeGraphTransport({
				onInvoke: async () => ({ invalid: true }),
			});
			const service = makeGraphService(fake.transport);

			const error = yield* Effect.flip(service.getGraphSnapshot("repo-1"));
			expect(error).toEqual({
				message: "Unexpected IPC response from `get_graph_snapshot`.",
				output: "Unexpected IPC response from `get_graph_snapshot`.",
				command: null,
				exitCode: null,
				failureClass: { kind: "Other" },
			});
		}),
	);

	it.effect("preserves typed CommandError values including IndexLocked", () =>
		Effect.gen(function* () {
			const lockedError: CommandError = {
				message: "Another git process is running",
				output: "fatal: index.lock",
				command: "git log",
				exitCode: 128,
				failureClass: {
					kind: "IndexLocked",
					lockPath: "/tmp/repo/.git/index.lock",
				},
			};
			const fake = makeFakeGraphTransport({
				onInvoke: () => Promise.reject(lockedError),
			});
			const service = makeGraphService(fake.transport);

			const error = yield* Effect.flip(
				service.getGraphHistoryPage("repo-1", 5000),
			);
			expect(error).toEqual(lockedError);
		}),
	);

	it.effect(
		"streams valid repositoryChanged events, ignores malformed payloads, and unlistens on close",
		() =>
			Effect.gen(function* () {
				const subscribed = yield* Deferred.make<void>();
				const fake = makeFakeGraphTransport({
					onSubscribed: (event) => {
						if (event === REPOSITORY_EVENTS.repositoryChanged) {
							Deferred.doneUnsafe(subscribed, Exit.void);
						}
					},
				});
				const service = makeGraphService(fake.transport);
				const scope = yield* Scope.make();

				const fiber = yield* service.repositoryChanges.pipe(
					Stream.take(2),
					Stream.runCollect,
					Effect.forkIn(scope),
				);
				yield* Deferred.await(subscribed);

				fake.emit(REPOSITORY_EVENTS.repositoryChanged, null);
				fake.emit(REPOSITORY_EVENTS.repositoryChanged, { repositoryId: 42 });
				fake.emit(REPOSITORY_EVENTS.repositoryChanged, {
					repositoryId: "repo-1",
				});
				fake.emit(REPOSITORY_EVENTS.repositoryChanged, {
					repositoryId: "repo-2",
				});

				expect(yield* Fiber.join(fiber)).toEqual([
					{ repositoryId: "repo-1" },
					{ repositoryId: "repo-2" },
				]);
				yield* Scope.close(scope, Exit.void);
				expect(fake.getUnlistenCount()).toBe(1);
			}),
	);

	it.effect(
		"logs warning when repositoryChanged subscription fails without crashing",
		() =>
			Effect.gen(function* () {
				const warnings: Array<unknown> = [];
				const logged = yield* Deferred.make<void>();
				const logger = Logger.make(({ message }) => {
					warnings.push(message);
					Deferred.doneUnsafe(logged, Exit.void);
				});
				const fake = makeFakeGraphTransport({
					onListen: () => Promise.reject(new Error("bridge unavailable")),
				});
				const service = makeGraphService(fake.transport);
				const scope = yield* Scope.make();

				yield* service.repositoryChanges.pipe(
					Stream.runDrain,
					Effect.provide(Logger.layer([logger])),
					Effect.forkIn(scope),
				);

				yield* Deferred.await(logged);
				yield* Scope.close(scope, Exit.void);
				expect(String(warnings[0])).toContain(
					"Failed to subscribe to graph repository changes",
				);
			}),
	);
});
