import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import type {
	CommandError,
	DiscardTarget,
	DiscardUnstagedResult,
	WorkingCopyStatus,
} from "../ipc/bindings";
import { makeWorkingCopyService } from "./working-copy-ipc";

const sampleStatus: WorkingCopyStatus = {
	entries: [
		{
			path: "src/app.ts",
			oldPath: null,
			pathBytes: Array.from(new TextEncoder().encode("src/app.ts")),
			oldPathBytes: null,
			changeType: "modified",
			side: "unstaged",
			conflicted: false,
		},
		{
			path: "README.md",
			oldPath: null,
			pathBytes: Array.from(new TextEncoder().encode("README.md")),
			oldPathBytes: null,
			changeType: "added",
			side: "staged",
			conflicted: false,
		},
	],
	changedFileCount: 2,
	operation: "none",
};

describe("makeWorkingCopyService", () => {
	it.effect("decodes working-copy status from get_working_copy_status", () =>
		Effect.gen(function* () {
			const calls: Array<{ command: string; args: unknown }> = [];
			const service = makeWorkingCopyService({
				invoke: async (command, args) => {
					calls.push({ command, args });
					return sampleStatus;
				},
			});

			const result = yield* service.getWorkingCopyStatus("repo-1");
			expect(result).toEqual(sampleStatus);
			expect(calls).toEqual([
				{
					command: "get_working_copy_status",
					args: { repositoryId: "repo-1" },
				},
			]);
		}),
	);

	it.effect("rejects malformed IPC responses with a typed CommandError", () =>
		Effect.gen(function* () {
			const service = makeWorkingCopyService({
				invoke: async () => ({ entries: "invalid", operation: "bogus" }),
			});

			const exit = yield* service
				.getWorkingCopyStatus("repo-1")
				.pipe(Effect.exit);
			expect(Exit.isFailure(exit)).toBe(true);
		}),
	);

	it.effect("propagates structured backend CommandError failures", () =>
		Effect.gen(function* () {
			const backendError: CommandError = {
				message: "Repository session `repo-missing` is not open.",
				output: "",
				command: null,
				exitCode: null,
				failureClass: { kind: "Other" },
			};
			const service = makeWorkingCopyService({
				invoke: () => Promise.reject(backendError),
			});

			const error = yield* service
				.getWorkingCopyStatus("repo-missing")
				.pipe(Effect.flip);
			expect(error).toEqual(backendError);
		}),
	);

	it.effect(
		"decodes DiscardUnstagedResult and passes repositoryId and targets",
		() =>
			Effect.gen(function* () {
				const calls: Array<{ command: string; args: unknown }> = [];
				const expected: DiscardUnstagedResult = {
					restoredTrackedCount: 1,
					deletedUntrackedCount: 2,
					skippedConflictedCount: 0,
				};
				const targets: ReadonlyArray<DiscardTarget> = [
					{
						pathBytes: Array.from(new TextEncoder().encode("src/app.ts")),
						kind: "tracked",
					},
					{
						pathBytes: Array.from(new TextEncoder().encode("tmp/a.txt")),
						kind: "untracked",
					},
				];
				const service = makeWorkingCopyService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						return expected;
					},
				});

				const result = yield* service.discardUnstagedChanges("repo-1", targets);
				expect(result).toEqual(expected);
				expect(calls).toEqual([
					{
						command: "discard_unstaged_changes",
						args: { repositoryId: "repo-1", targets },
					},
				]);
			}),
	);

	it.effect(
		"rejects malformed discard_unstaged_changes payloads and propagates backend errors",
		() =>
			Effect.gen(function* () {
				const malformedService = makeWorkingCopyService({
					invoke: async () => ({ restoredTrackedCount: -1 }),
				});
				const malformedExit = yield* malformedService
					.discardUnstagedChanges("repo-1", [])
					.pipe(Effect.exit);
				expect(Exit.isFailure(malformedExit)).toBe(true);

				const backendError: CommandError = {
					message: "Another git process is running.",
					output: "fatal: index.lock",
					command: "git restore --worktree -- src/app.ts",
					exitCode: 128,
					failureClass: {
						kind: "IndexLocked",
						lockPath: "/repo/.git/index.lock",
					},
				};
				const errorService = makeWorkingCopyService({
					invoke: () => Promise.reject(backendError),
				});
				const error = yield* errorService
					.discardUnstagedChanges("repo-1", [])
					.pipe(Effect.flip);
				expect(error).toEqual(backendError);
			}),
	);
});
