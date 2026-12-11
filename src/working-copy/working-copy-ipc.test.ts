import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import type { CommandError, WorkingCopyStatus } from "../ipc/bindings";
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
});
