import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type {
	CommandError,
	InteractiveRebaseEntry,
	InteractiveRebasePlan,
	OperationActionResult,
	RebasePlan,
} from "../ipc/bindings";
import { makeHistoryChangesService } from "./history-changes-ipc";
import { rebaseNeedsConfirmation } from "./history-changes-ipc-schemas";

const plan: RebasePlan = {
	branch: "topic",
	branchRef: "refs/heads/topic",
	onto: "main",
	ontoRef: "refs/heads/main",
	headOid: "a".repeat(40),
	ontoOid: "b".repeat(40),
	replayedCommitCount: 3,
	mergeCommitCount: 0,
	skippedCommitCount: 0,
	upstream: "origin/topic",
	upstreamCommitCount: 0,
};

const completed: OperationActionResult = {
	operation: "merge",
	command: "git merge --no-edit --end-of-options topic",
	outcome: { kind: "completed" },
	notice: null,
};

describe("HistoryChangesIpc", () => {
	it.effect(
		"invokes merge, inspect, rebase and cherry-pick commands and decodes their payloads",
		() =>
			Effect.gen(function* () {
				const calls: Array<{ command: string; args: unknown }> = [];
				const service = makeHistoryChangesService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						return command === "inspect_rebase" ? plan : completed;
					},
				});

				const merged = yield* service.mergeBranch(
					"repo-1",
					"refs/heads/topic",
					"c".repeat(40),
					"refs/heads/main",
					"b".repeat(40),
				);
				const inspected = yield* service.inspectRebase(
					"repo-1",
					"refs/heads/main",
					plan.ontoOid,
					plan.branchRef,
					plan.headOid,
				);
				yield* service.rebaseCurrentBranch(
					"repo-1",
					"refs/heads/main",
					plan.branchRef,
					plan.headOid,
					plan.ontoOid,
					plan.upstreamCommitCount,
				);
				yield* service.cherryPickCommit(
					"repo-1",
					"d".repeat(40),
					"refs/heads/main",
					"b".repeat(40),
				);

				expect(merged).toEqual(completed);
				expect(inspected).toEqual(plan);
				expect(calls).toEqual([
					{
						command: "merge_branch",
						args: {
							repositoryId: "repo-1",
							branchRef: "refs/heads/topic",
							expectedOid: "c".repeat(40),
							expectedHeadRef: "refs/heads/main",
							expectedHeadOid: "b".repeat(40),
						},
					},
					{
						command: "inspect_rebase",
						args: {
							repositoryId: "repo-1",
							ontoRef: "refs/heads/main",
							expectedOntoOid: plan.ontoOid,
							expectedHeadRef: plan.branchRef,
							expectedHeadOid: plan.headOid,
						},
					},
					{
						command: "rebase_current_branch",
						args: {
							repositoryId: "repo-1",
							ontoRef: "refs/heads/main",
							expectedBranchRef: plan.branchRef,
							expectedHeadOid: plan.headOid,
							expectedOntoOid: plan.ontoOid,
							expectedUpstreamCommitCount: 0,
						},
					},
					{
						command: "cherry_pick_commit",
						args: {
							repositoryId: "repo-1",
							commit: "d".repeat(40),
							expectedHeadRef: "refs/heads/main",
							expectedHeadOid: "b".repeat(40),
						},
					},
				]);
			}),
	);

	it.effect(
		"surfaces the refusal of a merge commit and rejects malformed plans (AC-077)",
		() =>
			Effect.gen(function* () {
				const refusal: CommandError = {
					message:
						"Cannot cherry-pick abc1234 because it is a merge commit: picking a merge needs a choice of mainline parent, which Canopy does not offer.",
					output: "",
					command: null,
					exitCode: null,
					failureClass: { kind: "Other" },
				};
				const refusing = makeHistoryChangesService({
					invoke: () => Promise.reject(refusal),
				});
				const error = yield* Effect.flip(
					refusing.cherryPickCommit(
						"repo-1",
						"e".repeat(40),
						"refs/heads/main",
						"b".repeat(40),
					),
				);
				expect(error).toEqual(refusal);

				const malformed = makeHistoryChangesService({
					invoke: async () => ({ ...plan, mergeCommitCount: -1 }),
				});
				const badPlan = yield* Effect.flip(
					malformed.inspectRebase(
						"repo-1",
						"refs/heads/main",
						plan.ontoOid,
						plan.branchRef,
						plan.headOid,
					),
				);
				expect(badPlan.message).toContain("Unexpected IPC response");
			}),
	);

	it("asks for confirmation when merges are dropped, commits skipped, or pushed commits rewritten (AC-091, AC-061)", () => {
		expect(rebaseNeedsConfirmation(plan)).toBe(false);
		expect(rebaseNeedsConfirmation({ ...plan, mergeCommitCount: 1 })).toBe(
			true,
		);
		expect(rebaseNeedsConfirmation({ ...plan, skippedCommitCount: 1 })).toBe(
			true,
		);
		expect(rebaseNeedsConfirmation({ ...plan, upstreamCommitCount: 2 })).toBe(
			true,
		);
	});

	it.effect(
		"invokes interactive rebase inspect and start commands and validates payloads (AC-058, AC-059)",
		() =>
			Effect.gen(function* () {
				const interactivePlan: InteractiveRebasePlan = {
					branch: "topic",
					branchRef: "refs/heads/topic",
					headOid: "a".repeat(40),
					baseOid: "b".repeat(40),
					baseShortOid: "bbbbbbb",
					baseSubject: "Base commit",
					commits: [
						{
							oid: "c".repeat(40),
							shortOid: "ccccccc",
							subject: "First",
							message: "First",
							authorName: "Ada",
						},
					],
					upstream: "origin/topic",
					upstreamCommitCount: 1,
				};
				const entries: ReadonlyArray<InteractiveRebaseEntry> = [
					{ oid: "c".repeat(40), action: "reword", message: "Updated first" },
				];
				const calls: Array<{ command: string; args: unknown }> = [];
				const service = makeHistoryChangesService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						return command === "inspect_interactive_rebase"
							? interactivePlan
							: { ...completed, operation: "rebase" };
					},
				});

				const inspected = yield* service.inspectInteractiveRebase(
					"repo-1",
					interactivePlan.baseOid,
					interactivePlan.branchRef,
					interactivePlan.headOid,
				);
				const started = yield* service.startInteractiveRebase(
					"repo-1",
					interactivePlan.baseOid,
					interactivePlan.branchRef,
					interactivePlan.headOid,
					interactivePlan.upstreamCommitCount,
					entries,
				);
				expect(inspected).toEqual(interactivePlan);
				expect(started.operation).toBe("rebase");
				expect(calls).toEqual([
					{
						command: "inspect_interactive_rebase",
						args: {
							repositoryId: "repo-1",
							baseCommit: interactivePlan.baseOid,
							expectedHeadRef: interactivePlan.branchRef,
							expectedHeadOid: interactivePlan.headOid,
						},
					},
					{
						command: "start_interactive_rebase",
						args: {
							repositoryId: "repo-1",
							baseOid: interactivePlan.baseOid,
							expectedBranchRef: interactivePlan.branchRef,
							expectedHeadOid: interactivePlan.headOid,
							expectedUpstreamCommitCount: 1,
							entries,
						},
					},
				]);
			}),
	);
});
