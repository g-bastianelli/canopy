import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { CommandError, OperationActionResult } from "../ipc/bindings";
import { makeOperationsService } from "./operations-ipc";

describe("OperationsIpc", () => {
	it.effect(
		"invokes continue, skip, and abort commands with expected operation and decodes outcomes",
		() =>
			Effect.gen(function* () {
				const calls: Array<{ command: string; args: unknown }> = [];
				const service = makeOperationsService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						switch (command) {
							case "continue_operation": {
								return {
									operation: "rebase",
									command: "git rebase --continue",
									outcome: {
										kind: "stoppedWithConflicts",
										operation: "rebase",
										conflictCount: 2,
									},
									notice: null,
								} satisfies OperationActionResult;
							}
							case "skip_operation": {
								return {
									operation: "cherryPick",
									command: "git cherry-pick --skip",
									outcome: {
										kind: "stoppedWithoutConflicts",
										operation: "cherryPick",
										canSkipOperation: false,
									},
									notice: null,
								} satisfies OperationActionResult;
							}
							case "abort_operation": {
								return {
									operation: "merge",
									command: "git merge --abort",
									outcome: { kind: "completed" },
									notice: "Autostash conflicts remain",
								} satisfies OperationActionResult;
							}
							default: {
								throw new Error(`Unexpected command ${command}`);
							}
						}
					},
				});

				const continued = yield* service.continueOperation(
					"repo-1",
					"rebase",
					"rebase-merge:1:2:abc",
				);
				const skipped = yield* service.skipOperation(
					"repo-1",
					"cherryPick",
					"cherry-pick:def",
				);
				const aborted = yield* service.abortOperation("repo-1", "merge");

				expect(continued.outcome).toEqual({
					kind: "stoppedWithConflicts",
					operation: "rebase",
					conflictCount: 2,
				});
				expect(skipped.outcome).toEqual({
					kind: "stoppedWithoutConflicts",
					operation: "cherryPick",
					canSkipOperation: false,
				});
				expect(aborted.outcome).toEqual({ kind: "completed" });
				expect(aborted.notice).toBe("Autostash conflicts remain");
				expect(calls).toEqual([
					{
						command: "continue_operation",
						args: {
							repositoryId: "repo-1",
							expectedOperation: "rebase",
							expectedOperationIdentity: "rebase-merge:1:2:abc",
						},
					},
					{
						command: "skip_operation",
						args: {
							repositoryId: "repo-1",
							expectedOperation: "cherryPick",
							expectedOperationIdentity: "cherry-pick:def",
						},
					},
					{
						command: "abort_operation",
						args: {
							repositoryId: "repo-1",
							expectedOperation: "merge",
							expectedOperationIdentity: null,
						},
					},
				]);
			}),
	);

	it.effect("surfaces typed CommandError and rejects malformed payloads", () =>
		Effect.gen(function* () {
			const ipcError: CommandError = {
				message: "hook failed",
				output: "hook failed",
				command: "git merge --continue",
				exitCode: 1,
				failureClass: { kind: "Other" },
			};
			const failing = makeOperationsService({
				invoke: () => Promise.reject(ipcError),
			});
			const err = yield* Effect.flip(failing.continueOperation("repo-1", null));
			expect(err).toEqual(ipcError);

			const malformed = makeOperationsService({
				invoke: async () => ({ unexpected: true }),
			});
			const badPayload = yield* Effect.flip(
				malformed.abortOperation("repo-1", "merge"),
			);
			expect(badPayload.message).toContain("Unexpected IPC response");
		}),
	);
});
