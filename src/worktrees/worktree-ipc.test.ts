import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { CommandError, OpenWorktreeResult } from "../ipc/bindings";
import { makeWorktreeService } from "./worktree-ipc";

describe("makeWorktreeService", () => {
	it.effect(
		"decodes openedInParadev, openedInCanopyTab, and missing responses",
		() =>
			Effect.gen(function* () {
				const calls: Array<{
					readonly command: string;
					readonly args: Record<string, unknown> | undefined;
				}> = [];
				const responses: Array<OpenWorktreeResult> = [
					{
						kind: "openedInParadev",
						workspace: {
							id: "ws-1",
							worktreePath: "/repos/wt-1",
							branch: "feat/wt-1",
							url: "paradev://v2-workspace/ws-1",
						},
					},
					{
						kind: "openedInCanopyTab",
						snapshot: {
							tabs: [
								{
									status: "open",
									id: "tab-2",
									repository: { id: "repo-2", name: "wt-2" },
								},
							],
							activeTabId: "tab-2",
							revision: 3,
						},
					},
					{
						kind: "missing",
						name: "wt-gone",
						path: "/repos/wt-gone",
						reason: "gitdir missing",
					},
				];
				const service = makeWorktreeService({
					invoke: (command, args) => {
						calls.push({ command, args });
						const next = responses.shift();
						return Promise.resolve(next);
					},
				});

				const first = yield* service.openWorktree(
					"repo-1",
					"/repos/wt-1",
					"paradev",
					Effect.die("Paradev does not need a tab session"),
				);
				const second = yield* service.openWorktree(
					"repo-1",
					"/repos/wt-2",
					"canopy",
					Effect.succeed(7),
				);
				const third = yield* service.openWorktree(
					"repo-1",
					"/repos/wt-gone",
					"canopy",
					Effect.succeed(7),
				);

				expect(calls).toEqual([
					{
						command: "open_worktree",
						args: {
							repositoryId: "repo-1",
							worktreePath: "/repos/wt-1",
							destination: "paradev",
							selectionSession: null,
						},
					},
					{
						command: "open_worktree",
						args: {
							repositoryId: "repo-1",
							worktreePath: "/repos/wt-2",
							destination: "canopy",
							selectionSession: 7,
						},
					},
					{
						command: "open_worktree",
						args: {
							repositoryId: "repo-1",
							worktreePath: "/repos/wt-gone",
							destination: "canopy",
							selectionSession: 7,
						},
					},
				]);
				expect(first.kind).toBe("openedInParadev");
				expect(second.kind).toBe("openedInCanopyTab");
				expect(third.kind).toBe("missing");
			}),
	);

	it.effect(
		"rejects malformed IPC payloads and preserves CommandError failures",
		() =>
			Effect.gen(function* () {
				const malformedService = makeWorktreeService({
					invoke: () => Promise.resolve({ kind: "unknown" }),
				});
				const malformed = yield* Effect.flip(
					malformedService.openWorktree(
						"repo-1",
						"/repos/wt-1",
						"paradev",
						Effect.succeed(7),
					),
				);
				expect(malformed.message).toContain("Unexpected IPC response");

				const backendError: CommandError = {
					message: "Repository session `repo-1` is not open.",
					output: "",
					command: null,
					exitCode: null,
					failureClass: { kind: "Other" },
				};
				const failingService = makeWorktreeService({
					invoke: () => Promise.reject(backendError),
				});
				const failure = yield* Effect.flip(
					failingService.openWorktree(
						"repo-1",
						"/repos/wt-1",
						"paradev",
						Effect.succeed(7),
					),
				);
				expect(failure).toEqual(backendError);
			}),
	);
});
