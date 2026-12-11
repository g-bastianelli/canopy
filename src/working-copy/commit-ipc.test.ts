import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { makeCommitService } from "./commit-ipc";

describe("CommitIpc", () => {
	it.effect(
		"invokes get_amend_context and decodes available and unavailable payloads",
		() =>
			Effect.gen(function* () {
				const calls: Array<{
					command: string;
					args: Record<string, unknown> | undefined;
				}> = [];
				const service = makeCommitService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						if (args?.["repositoryId"] === "repo-empty") {
							return { kind: "unavailable", reason: "noCommit" };
						}
						return {
							kind: "available",
							headHash: "1111111111111111111111111111111111111111",
							summary: "feat: initial",
							description: "body line",
							onUpstream: true,
							upstreamName: "origin/main",
						};
					},
				});

				const available = yield* service.getAmendContext("repo-1");
				expect(available).toEqual({
					kind: "available",
					headHash: "1111111111111111111111111111111111111111",
					summary: "feat: initial",
					description: "body line",
					onUpstream: true,
					upstreamName: "origin/main",
				});

				const unavailable = yield* service.getAmendContext("repo-empty");
				expect(unavailable).toEqual({
					kind: "unavailable",
					reason: "noCommit",
				});
				expect(calls).toEqual([
					{ command: "get_amend_context", args: { repositoryId: "repo-1" } },
					{
						command: "get_amend_context",
						args: { repositoryId: "repo-empty" },
					},
				]);
			}),
	);

	it.effect("invokes create_commit and decodes CommitResult", () =>
		Effect.gen(function* () {
			const calls: Array<{
				command: string;
				args: Record<string, unknown> | undefined;
			}> = [];
			const service = makeCommitService({
				invoke: async (command, args) => {
					calls.push({ command, args });
					return {
						hash: "2222222222222222222222222222222222222222",
						amended: Boolean(args?.["amend"]),
					};
				},
			});

			const result = yield* service.createCommit(
				"repo-1",
				"feat: commit",
				"details",
				true,
				"1111111111111111111111111111111111111111",
			);
			expect(result).toEqual({
				hash: "2222222222222222222222222222222222222222",
				amended: true,
			});
			expect(calls).toEqual([
				{
					command: "create_commit",
					args: {
						repositoryId: "repo-1",
						summary: "feat: commit",
						description: "details",
						amend: true,
						expectedHeadHash: "1111111111111111111111111111111111111111",
					},
				},
			]);
		}),
	);

	it.effect("rejects malformed IPC responses and forwards CommandErrors", () =>
		Effect.gen(function* () {
			const malformedService = makeCommitService({
				invoke: async () => ({ unexpected: true }),
			});
			const malformedExit = yield* Effect.exit(
				malformedService.getAmendContext("repo-1"),
			);
			expect(Exit.isFailure(malformedExit)).toBe(true);

			const failingService = makeCommitService({
				invoke: () =>
					Promise.reject({
						message: "Git could not create the commit (exit code 1).",
						output: "pre-commit hook failed",
						command: "git commit -m test",
						exitCode: 1,
						failureClass: { kind: "Other" },
					}),
			});
			const failed = yield* Effect.flip(
				failingService.createCommit("repo-1", "test", "", false, null),
			);
			expect(failed.output).toBe("pre-commit hook failed");
			expect(failed.exitCode).toBe(1);
		}),
	);
});
