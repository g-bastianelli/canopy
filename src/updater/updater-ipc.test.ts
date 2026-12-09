import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Logger, Scope, Stream } from "effect";
import {
	type AppUpdaterTransport,
	makeAppUpdater,
	UpdateCheckOutcome,
	UpdaterIpcError,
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
			return { _tag: "UpToDate", currentVersion: "0.1.0" };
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

describe("makeAppUpdater", () => {
	it.effect("decodes check_for_update outcomes across the IPC boundary", () =>
		Effect.gen(function* () {
			const fake = makeFakeTransport({
				onInvoke: async () => ({
					_tag: "Available",
					version: "0.2.0",
					currentVersion: "0.1.0",
					notes: "Faster graph layout",
				}),
			});
			const updater = makeAppUpdater(fake.transport);

			const outcome = yield* updater.checkForUpdate;
			expect(outcome).toEqual(
				UpdateCheckOutcome.Available({
					version: "0.2.0",
					currentVersion: "0.1.0",
					notes: "Faster graph layout",
				}),
			);
			expect(fake.calls).toEqual([
				{ command: "check_for_update", args: undefined },
			]);
		}),
	);

	it.effect(
		"rejects malformed check_for_update payloads with protocol error",
		() =>
			Effect.gen(function* () {
				const fake = makeFakeTransport({
					onInvoke: async () => ({ unexpected: true }),
				});
				const updater = makeAppUpdater(fake.transport);

				const flipped = yield* Effect.flip(updater.checkForUpdate);
				expect(flipped).toBeInstanceOf(UpdaterIpcError);
				expect(flipped.kind).toBe("protocol");
			}),
	);

	it.effect(
		"translates structured Rust command errors into typed failures",
		() =>
			Effect.gen(function* () {
				const fake = makeFakeTransport({
					onInvoke: (_command, args) => {
						if (args?.["version"] === "0.2.0") {
							return Promise.reject({
								_tag: "SignatureVerification",
								message: "signed version mismatch",
							});
						}
						return Promise.reject({ _tag: "CheckInProgress" });
					},
				});
				const updater = makeAppUpdater(fake.transport);

				const busyError = yield* Effect.flip(updater.checkForUpdate);
				expect(busyError.kind).toBe("busy");

				const sigError = yield* Effect.flip(updater.installUpdate("0.2.0"));
				expect(sigError.kind).toBe("signatureVerification");
				expect(sigError.reason).toContain("signed version mismatch");
				expect(fake.calls[1]).toEqual({
					command: "install_update",
					args: { version: "0.2.0" },
				});
			}),
	);

	it.effect(
		"streams install results so a reloaded window can resolve the banner",
		() =>
			Effect.gen(function* () {
				const subscribed = yield* Deferred.make<void>();
				const fake = makeFakeTransport({
					onSubscribed: (event) => {
						if (event === "canopy://update-install-finished") {
							Deferred.doneUnsafe(subscribed, Exit.void);
						}
					},
				});
				const updater = makeAppUpdater(fake.transport);

				const fiber = yield* updater.installFinished.pipe(
					Stream.take(2),
					Stream.runCollect,
					Effect.forkScoped,
				);

				yield* Deferred.await(subscribed);
				fake.emit("canopy://update-install-finished", { malformed: true });
				fake.emit("canopy://update-install-finished", {
					version: "0.2.0",
					error: { _tag: "Network", message: "timed out" },
				});
				fake.emit("canopy://update-install-finished", {
					version: "0.2.0",
					error: null,
				});

				const items = yield* Fiber.join(fiber);
				expect(items).toEqual([
					{
						version: "0.2.0",
						failure: new UpdaterIpcError({
							kind: "network",
							reason:
								"Could not fetch the update from GitHub Releases (timed out).",
						}),
					},
					{ version: "0.2.0", failure: null },
				]);
			}).pipe(Effect.scoped),
	);

	it.effect(
		"streams validated download progress and unlistens on scope close",
		() =>
			Effect.gen(function* () {
				const subscribed = yield* Deferred.make<void>();
				const fake = makeFakeTransport({
					onSubscribed: (event) => {
						if (event === "canopy://update-download-progress") {
							Deferred.doneUnsafe(subscribed, Exit.void);
						}
					},
				});
				const updater = makeAppUpdater(fake.transport);

				const scope = yield* Scope.make();
				const fiber = yield* updater.downloadProgress.pipe(
					Stream.take(2),
					Stream.runCollect,
					Effect.forkIn(scope),
				);

				yield* Deferred.await(subscribed);
				fake.emit("canopy://update-download-progress", { malformed: true });
				fake.emit("canopy://update-download-progress", {
					version: "0.2.0",
					downloadedBytes: 65_536,
					totalBytes: 131_072,
				});
				fake.emit("canopy://update-download-progress", {
					version: "0.2.0",
					downloadedBytes: 131_072,
					totalBytes: 131_072,
				});

				const items = yield* Fiber.join(fiber);
				yield* Scope.close(scope, Exit.void);

				expect(items).toEqual([
					{
						version: "0.2.0",
						downloadedBytes: 65_536,
						totalBytes: 131_072,
					},
					{
						version: "0.2.0",
						downloadedBytes: 131_072,
						totalBytes: 131_072,
					},
				]);
				expect(fake.getUnlistenCount()).toBeGreaterThanOrEqual(1);
			}),
	);

	it.effect(
		"logs a warning instead of dropping event subscription errors silently",
		() =>
			Effect.gen(function* () {
				const warnings: Array<unknown> = [];
				const logged = yield* Deferred.make<void>();
				const testLogger = Logger.make(({ message }) => {
					warnings.push(message);
					Deferred.doneUnsafe(logged, Exit.void);
				});

				const fake = makeFakeTransport({
					onListen: () => Promise.reject(new Error("event bridge offline")),
				});
				const updater = makeAppUpdater(fake.transport);

				const scope = yield* Scope.make();
				yield* updater.menuCheckRequests.pipe(
					Stream.runDrain,
					Effect.provide(Logger.layer([testLogger])),
					Effect.forkIn(scope),
				);

				yield* Deferred.await(logged);
				yield* Scope.close(scope, Exit.void);

				expect(warnings.length).toBe(1);
				expect(String(warnings[0])).toContain(
					"Failed to subscribe to updater event",
				);
			}),
	);
});
