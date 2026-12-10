import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type {
	BranchNameValidation,
	CommandError,
	CreateBranchResult,
	DeleteLocalBranchResult,
	LocalBranchDeletePlan,
} from "../ipc/bindings";
import { makeBranchesService } from "./branches-ipc";

describe("BranchesIpc", () => {
	it.effect(
		"invokes branch commands with exact arguments and decodes valid payloads",
		() =>
			Effect.gen(function* () {
				const calls: Array<{ command: string; args: unknown }> = [];
				const service = makeBranchesService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						switch (command) {
							case "validate_new_branch_name": {
								return {
									kind: "valid",
									branch: "feat/new",
								} satisfies BranchNameValidation;
							}
							case "create_branch": {
								return {
									kind: "created",
									branch: "feat/new",
									commit: "1111111111111111111111111111111111111111",
								} satisfies CreateBranchResult;
							}
							case "inspect_local_branch_delete": {
								return {
									kind: "refusedCheckedOutInWorktree",
									branch: "feat/wt",
									worktreeName: "wt-1",
									worktreePath: "/repos/wt-1",
									worktreeIsMissing: false,
									paradevWorkspace: {
										id: "ws-1",
										worktreePath: "/repos/wt-1",
										branch: "feat/wt",
										url: "paradev://v2-workspace/ws-1",
									},
								} satisfies LocalBranchDeletePlan;
							}
							case "delete_local_branch": {
								return {
									kind: "deleted",
									branch: "feat/old",
									configCleanupError: null,
								} satisfies DeleteLocalBranchResult;
							}
							default: {
								throw new Error(`Unexpected command ${command}`);
							}
						}
					},
				});

				const validation = yield* service.validateNewBranchName(
					"repo-1",
					"feat/new",
				);
				const created = yield* service.createBranch(
					"repo-1",
					"feat/new",
					"1111111111111111111111111111111111111111",
				);
				const plan = yield* service.inspectLocalBranchDelete(
					"repo-1",
					"feat/wt",
				);
				const deleted = yield* service.deleteLocalBranch(
					"repo-1",
					"feat/old",
					"1111111111111111111111111111111111111111",
					1,
				);

				expect(validation).toEqual({ kind: "valid", branch: "feat/new" });
				expect(created.kind).toBe("created");
				expect(plan.kind).toBe("refusedCheckedOutInWorktree");
				expect(deleted).toEqual({
					kind: "deleted",
					branch: "feat/old",
					configCleanupError: null,
				});
				expect(calls).toEqual([
					{
						command: "validate_new_branch_name",
						args: { repositoryId: "repo-1", branchName: "feat/new" },
					},
					{
						command: "create_branch",
						args: {
							repositoryId: "repo-1",
							branchName: "feat/new",
							commitHash: "1111111111111111111111111111111111111111",
						},
					},
					{
						command: "inspect_local_branch_delete",
						args: { repositoryId: "repo-1", branchName: "feat/wt" },
					},
					{
						command: "delete_local_branch",
						args: {
							repositoryId: "repo-1",
							branchName: "feat/old",
							expectedTipHash: "1111111111111111111111111111111111111111",
							expectedUnreachableCommitCount: 1,
						},
					},
				]);
			}),
	);

	it.effect(
		"rejects malformed payloads and preserves structured CommandError",
		() =>
			Effect.gen(function* () {
				const malformedService = makeBranchesService({
					invoke: async () => ({ kind: "confirm", branch: "x" }),
				});
				const malformedErr = yield* Effect.flip(
					malformedService.inspectLocalBranchDelete("repo-1", "x"),
				);
				expect(malformedErr.message).toContain("Unexpected IPC response");

				const backendError: CommandError = {
					message:
						"Another git process is running (lock file: .git/index.lock).",
					output: "fatal: Unable to create index.lock",
					command: "git switch --no-track -c feat/a 1111^{commit}",
					exitCode: 128,
					failureClass: {
						kind: "IndexLocked",
						lockPath: ".git/index.lock",
					},
				};
				const errorService = makeBranchesService({
					invoke: () => Promise.reject(backendError),
				});
				const err = yield* Effect.flip(
					errorService.createBranch("repo-1", "feat/a", "1111"),
				);
				expect(err).toEqual(backendError);

				const staleService = makeBranchesService({
					invoke: async () =>
						({
							kind: "confirmationChanged",
							branch: "feat/old",
							tipHash: "2222222222222222222222222222222222222222",
							unreachableCommitCount: 2,
						}) satisfies DeleteLocalBranchResult,
				});
				const staleResult = yield* staleService.deleteLocalBranch(
					"repo-1",
					"feat/old",
					"1111111111111111111111111111111111111111",
					0,
				);
				expect(staleResult).toEqual({
					kind: "confirmationChanged",
					branch: "feat/old",
					tipHash: "2222222222222222222222222222222222222222",
					unreachableCommitCount: 2,
				});
			}),
	);
});
