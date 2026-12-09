import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Logger, Scope, Stream } from "effect";
import {
	type AppUpdaterTransport,
	makeAppUpdater,
	UpdateStatus,
} from "./updater-ipc";

function makeFakeTransport(options?: {
	readonly onInvoke?: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
	readonly onListen?: (
		event: string,
		handler: (payload: unknown) => void,
	) => Promise<() => void>;
	readonly onSubscribed?: (event: string) => void;
}) {
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	const calls: Array<{
		readonly command: string;
		readonly args: Record<string, unknown> | undefined;
	}> = [];
	let unlistenCount = 0;

	const transport: AppUpdaterTransport = {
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

const STATUS_EVENT = "canopy://update-status";
const available = { _tag: "Available", version: "0.2.0", notes: null };
const installing = {
	_tag: "Installing",
	version: "0.2.0",
	downloadedBytes: 0,
	totalBytes: null,
	hidden: false,
};

function captureWarnings() {
	return Effect.gen(function* () {
		const warnings: Array<unknown> = [];
		const logged = yield* Deferred.make<void>();
		const logger = Logger.make(({ message }) => {
			warnings.push(message);
			Deferred.doneUnsafe(logged, Exit.void);
		});
		return { warnings, logged, layer: Logger.layer([logger]) };
	});
}

describe("makeAppUpdater", () => {
	it.effect(
		"reads the status after listening and drops stale or malformed snapshots",
		() =>
			Effect.gen(function* () {
				const read = yield* Deferred.make<void>();
				const fake = makeFakeTransport({
					// The change lands between listen and the read the webview makes on load.
					onSubscribed: () => {
						fake.emit(STATUS_EVENT, { revision: 2, status: installing });
					},
					onInvoke: async () => {
						Deferred.doneUnsafe(read, Exit.void);
						return { revision: 1, status: available };
					},
				});
				const updater = makeAppUpdater(fake.transport);

				const scope = yield* Scope.make();
				const statuses = yield* updater.statusChanges.pipe(
					Stream.take(2),
					Stream.runCollect,
					Effect.forkIn(scope),
				);
				yield* Deferred.await(read);
				fake.emit(STATUS_EVENT, { revision: 2, status: available });
				fake.emit(STATUS_EVENT, { revision: 3, status: { _tag: "Bogus" } });
				fake.emit(STATUS_EVENT, {
					revision: 4,
					status: { _tag: "Restarting", version: "0.2.0" },
				});

				expect(yield* Fiber.join(statuses)).toEqual([
					UpdateStatus.Installing({
						version: "0.2.0",
						downloadedBytes: 0,
						totalBytes: null,
						hidden: false,
					}),
					UpdateStatus.Restarting({ version: "0.2.0" }),
				]);
				expect(fake.calls).toEqual([
					{ command: "get_update_status", args: undefined },
				]);
				yield* Scope.close(scope, Exit.void);
				expect(fake.getUnlistenCount()).toBe(1);
			}),
	);

	it.effect("sends the banner's requests as fire-and-forget commands", () =>
		Effect.gen(function* () {
			const fake = makeFakeTransport();
			const updater = makeAppUpdater(fake.transport);

			yield* updater.checkForUpdate;
			yield* updater.installUpdate("0.2.0");
			yield* updater.dismissUpdate;

			expect(fake.calls).toEqual([
				{ command: "check_for_update", args: undefined },
				{ command: "install_update", args: { version: "0.2.0" } },
				{ command: "dismiss_update", args: undefined },
			]);
		}),
	);

	it.effect("logs a failed command instead of failing the banner", () =>
		Effect.gen(function* () {
			const capture = yield* captureWarnings();
			const fake = makeFakeTransport({
				onInvoke: () => Promise.reject(new Error("bridge offline")),
			});
			const updater = makeAppUpdater(fake.transport);

			yield* updater.checkForUpdate.pipe(Effect.provide(capture.layer));

			expect(capture.warnings.map(String)).toEqual([
				expect.stringContaining("Updater command failed"),
			]);
		}),
	);

	it.effect(
		"logs a warning instead of dropping event subscription errors silently",
		() =>
			Effect.gen(function* () {
				const capture = yield* captureWarnings();
				const fake = makeFakeTransport({
					onListen: () => Promise.reject(new Error("event bridge offline")),
				});
				const updater = makeAppUpdater(fake.transport);

				const scope = yield* Scope.make();
				yield* updater.statusChanges.pipe(
					Stream.runDrain,
					Effect.provide(capture.layer),
					Effect.forkIn(scope),
				);

				yield* Deferred.await(capture.logged);
				yield* Scope.close(scope, Exit.void);

				expect(String(capture.warnings[0])).toContain(
					"Failed to subscribe to update status",
				);
			}),
	);
});
