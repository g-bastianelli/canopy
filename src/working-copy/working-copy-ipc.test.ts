import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import type {
	CommandError,
	DiscardTarget,
	DiscardUnstagedResult,
	WorkingCopyFileDiff,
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
	operationIdentity: null,
	canSkipOperation: false,
};

const sampleFileDiff: WorkingCopyFileDiff = {
	side: "unstaged",
	diff: {
		path: "src/app.ts",
		oldPath: null,
		status: "modified",
		isBinary: false,
		additions: 1,
		deletions: 0,
		oldMode: "100644",
		newMode: "100644",
		isTruncated: false,
		hunks: [
			{
				header: "@@ -1,1 +1,2 @@",
				oldStart: 1,
				oldCount: 1,
				newStart: 1,
				newCount: 2,
				lines: [
					{ kind: "context", oldLine: 1, newLine: 1, text: "a" },
					{ kind: "addition", oldLine: null, newLine: 2, text: "b" },
				],
			},
		],
	},
	isUntracked: false,
	isConflicted: false,
	canStageLines: true,
	diffFingerprint: "fp-1",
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

	it.effect(
		"decodes working-copy file diff and sends staging/unstaging commands",
		() =>
			Effect.gen(function* () {
				const calls: Array<{ command: string; args: unknown }> = [];
				const pathBytes = Array.from(new TextEncoder().encode("src/app.ts"));
				const oldPathBytes = Array.from(new TextEncoder().encode("src/old.ts"));
				const service = makeWorkingCopyService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						if (command === "get_working_copy_file_diff") {
							return sampleFileDiff;
						}
						return null;
					},
				});

				const diff = yield* service.getWorkingCopyFileDiff(
					"repo-1",
					"unstaged",
					pathBytes,
					null,
				);
				expect(diff).toEqual(sampleFileDiff);

				yield* service.stageFile("repo-1", pathBytes, oldPathBytes);
				yield* service.unstageFile("repo-1", pathBytes, oldPathBytes);
				yield* service.stageLines(
					"repo-1",
					pathBytes,
					[{ hunkIndex: 0, lineIndex: 1 }],
					"fp-1",
				);
				yield* service.unstageLines(
					"repo-1",
					pathBytes,
					oldPathBytes,
					[{ hunkIndex: 0, lineIndex: 1 }],
					"fp-1",
				);

				expect(calls).toEqual([
					{
						command: "get_working_copy_file_diff",
						args: {
							repositoryId: "repo-1",
							side: "unstaged",
							pathBytes,
							oldPathBytes: null,
						},
					},
					{
						command: "stage_file",
						args: { repositoryId: "repo-1", pathBytes, oldPathBytes },
					},
					{
						command: "unstage_file",
						args: { repositoryId: "repo-1", pathBytes, oldPathBytes },
					},
					{
						command: "stage_lines",
						args: {
							repositoryId: "repo-1",
							pathBytes,
							selectedLines: [{ hunkIndex: 0, lineIndex: 1 }],
							expectedFingerprint: "fp-1",
						},
					},
					{
						command: "unstage_lines",
						args: {
							repositoryId: "repo-1",
							pathBytes,
							oldPathBytes,
							selectedLines: [{ hunkIndex: 0, lineIndex: 1 }],
							expectedFingerprint: "fp-1",
						},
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

			const diffExit = yield* service
				.getWorkingCopyFileDiff("repo-1", "unstaged", [97], null)
				.pipe(Effect.exit);
			expect(Exit.isFailure(diffExit)).toBe(true);
		}),
	);

	it.effect(
		"propagates IndexLocked and Other CommandError failures without retrying",
		() =>
			Effect.gen(function* () {
				const lockError: CommandError = {
					message:
						"Another git process is running (lock file: /repo/.git/index.lock).",
					output:
						"fatal: Unable to create '/repo/.git/index.lock': File exists.",
					command: "git add -- :(literal)a.txt",
					exitCode: 128,
					failureClass: {
						kind: "IndexLocked",
						lockPath: "/repo/.git/index.lock",
					},
				};
				let invocations = 0;
				const service = makeWorkingCopyService({
					invoke: () => {
						invocations += 1;
						return Promise.reject(lockError);
					},
				});

				const error = yield* service
					.stageFile("repo-1", [97], null)
					.pipe(Effect.flip);
				expect(error).toEqual(lockError);
				expect(invocations).toBe(1);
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
