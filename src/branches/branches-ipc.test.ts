import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type {
	BranchNameValidation,
	CheckoutBranchResult,
	CheckoutTarget,
	CommandError,
	CreateBranchResult,
	DeleteLocalBranchResult,
	DeleteRemoteBranchResult,
	DeleteWorktreeAndBranchResult,
	LocalBranchDeletePlan,
	RemoteBranchDeletePlan,
	StashAndSwitchResult,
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
									worktreeDelete: null,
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
		"invokes delete_worktree_and_branch with the workspace id and decodes a kept branch",
		() =>
			Effect.gen(function* () {
				const calls: Array<{ command: string; args: unknown }> = [];
				const kept: DeleteWorktreeAndBranchResult = {
					kind: "branchKept",
					branch: "feat/wt",
					error: {
						message: "Branch 'feat/wt' is still checked out in a worktree.",
						output: "",
						command: null,
						exitCode: null,
						failureClass: { kind: "Other" },
					},
				};
				const service = makeBranchesService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						return kept;
					},
				});

				const offer = {
					worktreePath: "/repos/wt-1",
					paradevWorkspaceId: "ws-1",
					tipHash: "1111111111111111111111111111111111111111",
					unreachableCommitCount: 2,
				};
				const result = yield* service.deleteWorktreeAndBranch(
					"repo-1",
					"feat/wt",
					offer,
				);

				expect(result).toEqual(kept);
				expect(calls).toEqual([
					{
						command: "delete_worktree_and_branch",
						args: {
							repositoryId: "repo-1",
							branchName: "feat/wt",
							expected: offer,
						},
					},
				]);

				const malformed = makeBranchesService({
					invoke: async () => ({ kind: "branchKept", branch: "feat/wt" }),
				});
				const error = yield* Effect.flip(
					malformed.deleteWorktreeAndBranch("repo-1", "feat/wt", offer),
				);
				expect(error.message).toContain("Unexpected IPC response");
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

	it.effect(
		"invokes checkout_branch and stash_and_switch with exact payloads and propagates CheckoutBlockedByLocalChanges without retrying",
		() =>
			Effect.gen(function* () {
				const calls: Array<{ command: string; args: unknown }> = [];
				const stash = {
					hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					baseCommit: "1111111111111111111111111111111111111111",
					message: "Before switching to feat/topic",
					timestamp: 1_733_600_200,
					selector: "refs/stash@{0}",
				};
				const switchError: CommandError = {
					message: "fatal: 'feat/topic' is already used by worktree",
					output: "fatal: 'feat/topic' is already used by worktree",
					command: "git switch --no-guess feat/topic",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const service = makeBranchesService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						switch (command) {
							case "checkout_branch": {
								return {
									branch: "feat/topic",
									createdTracking: "origin/feat/topic",
									hookError: null,
								} satisfies CheckoutBranchResult;
							}
							case "stash_and_switch": {
								return {
									kind: "switchFailedAfterStash",
									branch: "feat/topic",
									stash,
									error: switchError,
								} satisfies StashAndSwitchResult;
							}
							default: {
								throw new Error(`Unexpected command ${command}`);
							}
						}
					},
				});

				const target: CheckoutTarget = {
					kind: "remote",
					remote: "origin",
					branch: "feat/topic",
				};
				const checkoutOutcome = yield* service.checkoutBranch("repo-1", target);
				const stashSwitchOutcome = yield* service.stashAndSwitch("repo-1", {
					kind: "local",
					branch: "feat/topic",
				});

				expect(checkoutOutcome).toEqual({
					branch: "feat/topic",
					createdTracking: "origin/feat/topic",
					hookError: null,
				});
				expect(stashSwitchOutcome).toEqual({
					kind: "switchFailedAfterStash",
					branch: "feat/topic",
					stash,
					error: switchError,
				});
				expect(calls).toEqual([
					{
						command: "checkout_branch",
						args: { repositoryId: "repo-1", target },
					},
					{
						command: "stash_and_switch",
						args: {
							repositoryId: "repo-1",
							target: { kind: "local", branch: "feat/topic" },
						},
					},
				]);

				const blockedErr: CommandError = {
					message: "Your local changes would be overwritten",
					output: "error: Your local changes would be overwritten",
					command: "git switch --no-guess feat/topic",
					exitCode: 1,
					failureClass: { kind: "CheckoutBlockedByLocalChanges" },
				};
				let attempts = 0;
				const failingService = makeBranchesService({
					invoke: () => {
						attempts += 1;
						return Promise.reject(blockedErr);
					},
				});
				const actualErr = yield* Effect.flip(
					failingService.checkoutBranch("repo-1", {
						kind: "local",
						branch: "feat/topic",
					}),
				);
				expect(attempts).toBe(1);
				expect(actualErr).toEqual(blockedErr);
			}),
	);

	it.effect(
		"invokes inspect_remote_branch_delete and delete_remote_branch, rejects malformed payloads, and propagates errors without retry (AC-093)",
		() =>
			Effect.gen(function* () {
				const calls: Array<{ command: string; args: unknown }> = [];
				const service = makeBranchesService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						switch (command) {
							case "inspect_remote_branch_delete": {
								return {
									kind: "confirm",
									remote: "origin",
									branch: "feat/remote",
									remoteBranch: "feat/remote",
									tipHash: "1111111111111111111111111111111111111111",
									unreachableCommitCount: 2,
								} satisfies RemoteBranchDeletePlan;
							}
							case "delete_remote_branch": {
								return {
									kind: "deleted",
									remote: "origin",
									branch: "feat/remote",
								} satisfies DeleteRemoteBranchResult;
							}
							default: {
								throw new Error(`Unexpected command ${command}`);
							}
						}
					},
				});

				const plan = yield* service.inspectRemoteBranchDelete(
					"repo-1",
					"origin",
					"feat/remote",
				);
				const deleted = yield* service.deleteRemoteBranch(
					"repo-1",
					"origin",
					"feat/remote",
					"feat/remote",
					"1111111111111111111111111111111111111111",
					2,
				);
				expect(plan).toEqual({
					kind: "confirm",
					remote: "origin",
					branch: "feat/remote",
					remoteBranch: "feat/remote",
					tipHash: "1111111111111111111111111111111111111111",
					unreachableCommitCount: 2,
				});
				expect(deleted).toEqual({
					kind: "deleted",
					remote: "origin",
					branch: "feat/remote",
				});
				expect(calls).toEqual([
					{
						command: "inspect_remote_branch_delete",
						args: {
							repositoryId: "repo-1",
							remote: "origin",
							branch: "feat/remote",
						},
					},
					{
						command: "delete_remote_branch",
						args: {
							repositoryId: "repo-1",
							remote: "origin",
							branch: "feat/remote",
							expectedRemoteBranch: "feat/remote",
							expectedTipHash: "1111111111111111111111111111111111111111",
							expectedUnreachableCommitCount: 2,
						},
					},
				]);

				const malformedService = makeBranchesService({
					invoke: async () => ({
						kind: "confirm",
						remote: "origin",
						branch: "feat/remote",
						tipHash: "1111111111111111111111111111111111111111",
						unreachableCommitCount: Number.NaN,
					}),
				});
				const malformedErr = yield* Effect.flip(
					malformedService.inspectRemoteBranchDelete(
						"repo-1",
						"origin",
						"feat/remote",
					),
				);
				expect(malformedErr.message).toContain("Unexpected IPC response");

				const remoteError: CommandError = {
					message: "remote: deletion refused by policy",
					output: "remote: deletion refused by policy",
					command: "git push --delete -- origin refs/heads/feat/remote",
					exitCode: 1,
					failureClass: { kind: "Other" },
				};
				let attempts = 0;
				const failingService = makeBranchesService({
					invoke: () => {
						attempts += 1;
						return Promise.reject(remoteError);
					},
				});
				const err = yield* Effect.flip(
					failingService.deleteRemoteBranch(
						"repo-1",
						"origin",
						"feat/remote",
						"feat/remote",
						"1111111111111111111111111111111111111111",
						2,
					),
				);
				expect(attempts).toBe(1);
				expect(err).toEqual(remoteError);
			}),
	);
});
