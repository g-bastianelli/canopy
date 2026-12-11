import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type {
	CommandError,
	ConflictFile,
	ResolveConflictResult,
} from "../ipc/bindings";
import { makeConflictsService } from "./conflicts-ipc";

describe("ConflictsIpc", () => {
	it.effect(
		"invokes get_conflict_file and resolve_conflict_file with repositoryId, pathBytes, and expectedVersion",
		() =>
			Effect.gen(function* () {
				const calls: Array<{
					readonly command: string;
					readonly args: Record<string, unknown> | undefined;
				}> = [];

				const sampleConflict: ConflictFile = {
					path: "src/app.ts",
					pathBytes: [115, 114, 99, 47, 97, 112, 112, 46, 116, 115],
					version: "v1|b=-|c=100644:aaa|i=100644:bbb|wt=file:1:0:0",
					operation: "merge",
					labels: {
						currentLabel: "Current (main)",
						incomingLabel: "Incoming (topic)",
					},
					content: {
						kind: "text",
						segments: [
							{
								kind: "conflict",
								blockIndex: 0,
								currentStartLine: 1,
								currentLines: ["current"],
								currentLineEndings: ["\n"],
								incomingStartLine: 1,
								incomingLines: ["incoming"],
								incomingLineEndings: ["\n"],
								resultLines: [],
								resultLineEndings: [],
							},
						],
						conflictCount: 1,
						lineEnding: "lf",
					},
				};
				const sampleResult: ResolveConflictResult = {
					path: "src/app.ts",
					remainingConflictCount: 0,
				};

				const service = makeConflictsService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						return command === "get_conflict_file"
							? sampleConflict
							: sampleResult;
					},
				});

				const loaded = yield* service.getConflictFile(
					"repo-1",
					sampleConflict.pathBytes,
				);
				const resolved = yield* service.resolveConflictFile(
					"repo-1",
					sampleConflict.pathBytes,
					sampleConflict.version,
					{
						kind: "text",
						content: "current\n",
					},
				);

				expect(loaded).toEqual(sampleConflict);
				expect(resolved).toEqual(sampleResult);
				expect(calls).toEqual([
					{
						command: "get_conflict_file",
						args: {
							repositoryId: "repo-1",
							pathBytes: sampleConflict.pathBytes,
						},
					},
					{
						command: "resolve_conflict_file",
						args: {
							repositoryId: "repo-1",
							pathBytes: sampleConflict.pathBytes,
							expectedVersion: sampleConflict.version,
							resolution: { kind: "text", content: "current\n" },
						},
					},
				]);
			}),
	);

	it.effect(
		"preserves CommandError on rejection and fails on malformed IPC payload",
		() =>
			Effect.gen(function* () {
				const lockError: CommandError = {
					message: "Another git process is running",
					output: "fatal: index.lock exists",
					command: "git add -- src/app.ts",
					exitCode: 128,
					failureClass: {
						kind: "IndexLocked",
						lockPath: "/repo/.git/index.lock",
					},
				};

				const failingService = makeConflictsService({
					invoke: async () => Promise.reject(lockError),
				});
				const rejected = yield* Effect.flip(
					failingService.resolveConflictFile("repo-1", [97], "v1", {
						kind: "keepCurrent",
					}),
				);
				expect(rejected).toEqual(lockError);

				const invalidService = makeConflictsService({
					invoke: async () => ({ bad: true }),
				});
				const invalid = yield* Effect.flip(
					invalidService.getConflictFile("repo-1", [97]),
				);
				expect(invalid.message).toContain("Unexpected IPC response");
			}),
	);
});
