import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import {
	CherryPickCommit,
	InspectInteractiveRebase,
	InspectRebase,
	InteractiveRebaseDialog,
	InteractiveRebaseDialogEvents,
	MergeBranch,
	RebaseConfirmDialog,
	RebaseConfirmDialogEvents,
	RebaseCurrentBranch,
	StartInteractiveRebase,
} from "../history";
import type {
	CommandError,
	GraphCommit,
	GraphSnapshot,
	InteractiveRebasePlan,
	RebasePlan,
	WorkingCopyStatus,
} from "../ipc/bindings";
import {
	EMPTY_PULL_REQUEST_STATE,
	PullRequestStateKey,
} from "../pull-requests";
import { EMPTY_WORKING_COPY_STATUS } from "../working-copy";
import {
	GraphViewNoDeps,
	LoadGraphSnapshot,
	ReloadGraphPages,
} from "./graph-view";
import { GraphViewMessage } from "./graph-view-model";
import { ObserveViewportHeight } from "./graph-viewport-mount";

const BASE_HASH = "1".repeat(40);
const MAIN_HASH = "2".repeat(40);
const TOPIC_HASH = "3".repeat(40);
const MERGE_HASH = "4".repeat(40);
const REMOTE_HASH = "5".repeat(40);

function makeCommits(): ReadonlyArray<GraphCommit> {
	return [
		{
			hash: MERGE_HASH,
			parents: [MAIN_HASH, TOPIC_HASH],
			authorName: "Ada Lovelace",
			authorEmail: "ada@example.com",
			authorTimestamp: 1_733_600_400,
			subject: "Merge branch 'topic'",
		},
		{
			hash: REMOTE_HASH,
			parents: [MAIN_HASH],
			authorName: "Ada Lovelace",
			authorEmail: "ada@example.com",
			authorTimestamp: 1_733_600_300,
			subject: "Remote change",
		},
		{
			hash: TOPIC_HASH,
			parents: [BASE_HASH],
			authorName: "Ada Lovelace",
			authorEmail: "ada@example.com",
			authorTimestamp: 1_733_600_200,
			subject: "Topic work",
		},
		{
			hash: MAIN_HASH,
			parents: [BASE_HASH],
			authorName: "Ada Lovelace",
			authorEmail: "ada@example.com",
			authorTimestamp: 1_733_600_100,
			subject: "Main work",
		},
		{
			hash: BASE_HASH,
			parents: [],
			authorName: "Ada Lovelace",
			authorEmail: "ada@example.com",
			authorTimestamp: 1_733_600_000,
			subject: "Initial commit",
		},
	];
}

function makeSnapshot(): GraphSnapshot {
	return {
		history: {
			commits: [...makeCommits()],
			offset: 0,
			pageSize: 5000,
			hasMore: false,
			nextOffset: null,
		},
		refs: {
			head: {
				kind: "branch",
				name: "main",
				refName: "refs/heads/main",
				commit: MAIN_HASH,
				isLossyName: false,
			},
			localBranches: [
				{
					name: "main",
					refName: "refs/heads/main",
					target: MAIN_HASH,
					upstream: null,
					isLossyName: false,
				},
				{
					name: "topic",
					refName: "refs/heads/topic",
					target: TOPIC_HASH,
					upstream: null,
					isLossyName: false,
				},
				{
					name: "merged-branch",
					refName: "refs/heads/merged-branch",
					target: MERGE_HASH,
					upstream: null,
					isLossyName: false,
				},
			],
			remoteBranches: [
				{
					name: "origin/release",
					refName: "refs/remotes/origin/release",
					remote: "origin",
					branch: "release",
					target: REMOTE_HASH,
					isDefault: false,
					isLossyName: false,
				},
			],
			tags: [],
		},
		worktrees: [],
		stashes: [],
	};
}

function loadGraphScene(
	repositoryId: string,
	snapshot: GraphSnapshot = makeSnapshot(),
	workingCopy: WorkingCopyStatus = EMPTY_WORKING_COPY_STATUS,
) {
	return Effect.gen(function* () {
		const scene = yield* HtmlScene.make(GraphViewNoDeps, {
			repositoryId,
			repositoryName: "canopy",
		});
		scene
			.shared(OperationStateKey, { runningByRepository: {} })
			.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
			.expectExact(LoadGraphSnapshot.make({ repositoryId, generation: 1 }))
			.resolve(
				LoadGraphSnapshot,
				GraphViewMessage.SucceededLoadSnapshot({
					snapshot,
					workingCopy,
					workingCopyError: null,
					generation: 1,
				}),
			)
			.mounted(ObserveViewportHeight, 400);
		return scene;
	});
}

describe("GraphView history changes (NOT-1005)", () => {
	it.effect(
		"merges local and remote branches from context menus and reloads the graph (AC-055)",
		() =>
			Effect.gen(function* () {
				const snapshot = makeSnapshot();
				const scene = yield* loadGraphScene("repo-merge", snapshot);

				// Local branch merge completes cleanly.
				scene
					.fire(Locator.attr("data-branch-name", "topic"), "contextmenu", {
						x: 80,
						y: 120,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", { name: "Merge topic into main" }),
					)
					.expectExact(MergeBranch)
					.resolve(MergeBranch, {
						operation: "merge",
						command: "git merge --no-edit --end-of-options topic",
						outcome: { kind: "completed" },
						notice: null,
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-merge",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					);

				// Remote branch merge stops on conflicts and arms the conflict view on reload.
				const conflictedWorkingCopy: WorkingCopyStatus = {
					entries: [
						{
							path: "shared.txt",
							oldPath: null,
							pathBytes: [115, 104, 97, 114, 101, 100, 46, 116, 120, 116],
							oldPathBytes: null,
							changeType: "conflicted",
							side: "unstaged",
							conflicted: true,
						},
					],
					changedFileCount: 1,
					operation: "merge",
					operationIdentity: "merge:abc",
					canSkipOperation: false,
				};

				scene
					.fire(
						Locator.attr("data-remote-branch", "origin/release"),
						"contextmenu",
						{ x: 80, y: 80 },
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", {
							name: "Merge origin/release into main",
						}),
					)
					.expectExact(MergeBranch)
					.resolve(MergeBranch, {
						operation: "merge",
						command: "git merge --no-edit --end-of-options origin/release",
						outcome: {
							kind: "stoppedWithConflicts",
							operation: "merge",
							conflictCount: 1,
						},
						notice: null,
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-merge",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: conflictedWorkingCopy,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expect(Locator.attr("data-banner", "operation"))
					.toExist()
					.expect(Locator.className("graph-conflict-shell"))
					.toExist();
			}),
	);

	it.effect(
		"starts a clean rebase directly, warns before dropping merges or rewriting upstream commits, and runs only after confirmation (AC-056, AC-091, AC-061)",
		() =>
			Effect.gen(function* () {
				const snapshot = makeSnapshot();
				const scene = yield* loadGraphScene("repo-rebase", snapshot);

				// 1. Clean rebase starts immediately without opening RebaseConfirmDialog.
				const cleanPlan: RebasePlan = {
					branch: "main",
					branchRef: "refs/heads/main",
					onto: "topic",
					ontoRef: "refs/heads/topic",
					headOid: MAIN_HASH,
					ontoOid: TOPIC_HASH,
					replayedCommitCount: 1,
					mergeCommitCount: 0,
					skippedCommitCount: 0,
					upstream: null,
					upstreamCommitCount: 0,
				};

				scene
					.fire(Locator.attr("data-branch-name", "topic"), "contextmenu", {
						x: 80,
						y: 120,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", { name: "Rebase main onto topic" }),
					)
					.expectExact(InspectRebase)
					.resolve(InspectRebase, cleanPlan)
					.expectExact(RebaseCurrentBranch)
					.resolve(RebaseCurrentBranch, {
						operation: "rebase",
						command: "git rebase --no-rebase-merges --end-of-options topic",
						outcome: { kind: "completed" },
						notice: null,
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-rebase",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					);

				// 2. Rebase with merge commits and upstream commits warns and waits for confirmation.
				const riskyPlan: RebasePlan = {
					branch: "main",
					branchRef: "refs/heads/main",
					onto: "origin/release",
					ontoRef: "refs/remotes/origin/release",
					headOid: MAIN_HASH,
					ontoOid: REMOTE_HASH,
					replayedCommitCount: 3,
					mergeCommitCount: 1,
					skippedCommitCount: 0,
					upstream: "origin/main",
					upstreamCommitCount: 2,
				};

				scene
					.fire(
						Locator.attr("data-remote-branch", "origin/release"),
						"contextmenu",
						{ x: 80, y: 80 },
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", {
							name: "Rebase main onto origin/release",
						}),
					)
					.expectExact(InspectRebase)
					.resolve(InspectRebase, riskyPlan)
					.expectNone()
					.childEmit(
						RebaseConfirmDialog,
						"rebase-dialog-1",
						RebaseConfirmDialogEvents.Closed(),
					)
					.expectNone();

				// Open again and confirm -> runs RebaseCurrentBranch.
				scene
					.fire(
						Locator.attr("data-remote-branch", "origin/release"),
						"contextmenu",
						{ x: 80, y: 80 },
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", {
							name: "Rebase main onto origin/release",
						}),
					)
					.expectExact(InspectRebase)
					.resolve(InspectRebase, riskyPlan)
					.expectNone()
					.childEmit(
						RebaseConfirmDialog,
						"rebase-dialog-2",
						RebaseConfirmDialogEvents.Confirmed({
							ontoRef: riskyPlan.ontoRef,
							onto: riskyPlan.onto,
							expectedBranchRef: riskyPlan.branchRef,
							expectedHeadOid: riskyPlan.headOid,
							expectedOntoOid: riskyPlan.ontoOid,
							expectedUpstreamCommitCount: riskyPlan.upstreamCommitCount,
						}),
					)
					.expectExact(RebaseCurrentBranch)
					.resolve(RebaseCurrentBranch, {
						operation: "rebase",
						command:
							"git rebase --no-rebase-merges --end-of-options origin/release",
						outcome: { kind: "completed" },
						notice: null,
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-rebase",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					);
			}),
	);

	it.effect(
		"cherry-picks a non-merge commit and refuses a merge commit with the reason (AC-057, AC-077)",
		() =>
			Effect.gen(function* () {
				const snapshot = makeSnapshot();
				const scene = yield* loadGraphScene("repo-pick", snapshot);

				// 1. Merge commit refuses cherry-pick in the context menu with the reason.
				scene
					.fire(Locator.attr("data-commit-hash", MERGE_HASH), "contextmenu", {
						x: 100,
						y: 60,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(Locator.attr("data-branch-action", "cherry-pick-commit"))
					.toBeAbsent()
					.expect(
						Locator.attr("data-branch-action", "cherry-pick-refused-merge"),
					)
					.toHaveText(
						"Merge commits cannot be cherry-picked: picking one needs a choice of mainline parent.",
					)
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true });

				// 2. Non-merge commit not on HEAD offers Cherry-pick and runs CherryPickCommit.
				scene
					.fire(Locator.attr("data-commit-hash", TOPIC_HASH), "contextmenu", {
						x: 100,
						y: 120,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", {
							name: `Cherry-pick ${TOPIC_HASH.slice(0, 7)}`,
						}),
					)
					.expectExact(CherryPickCommit)
					.resolve(CherryPickCommit, {
						operation: "cherryPick",
						command: `git cherry-pick --end-of-options ${TOPIC_HASH}`,
						outcome: { kind: "completed" },
						notice: null,
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-pick",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					);
			}),
	);

	it.effect(
		"disables Merge, Rebase and Cherry-pick while another operation runs and surfaces command failures without retrying (AC-071, AC-093)",
		() =>
			Effect.gen(function* () {
				const snapshot = makeSnapshot();
				const scene = yield* loadGraphScene("repo-gate", snapshot);

				// Busy operation gate disables Merge, Rebase and Cherry-pick (AC-071).
				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-gate": "commit" },
					})
					.fire(Locator.attr("data-branch-name", "topic"), "contextmenu", {
						x: 80,
						y: 120,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(
						HtmlLocator.role("menuitem", { name: "Merge topic into main" }),
					)
					.toBeDisabled()
					.expect(
						HtmlLocator.role("menuitem", { name: "Rebase main onto topic" }),
					)
					.toBeDisabled()
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.fire(Locator.attr("data-commit-hash", TOPIC_HASH), "contextmenu", {
						x: 80,
						y: 120,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(
						HtmlLocator.role("menuitem", {
							name: `Cherry-pick ${TOPIC_HASH.slice(0, 7)}`,
						}),
					)
					.toBeDisabled()
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true });

				// Clear gate, fail MergeBranch -> error surface shown, command not retried (AC-093).
				const gitError: CommandError = {
					message:
						"error: Your local changes to the following files would be overwritten by merge",
					output:
						"error: Your local changes to the following files would be overwritten by merge",
					command: "git merge --no-edit --end-of-options topic",
					exitCode: 1,
					failureClass: { kind: "Other" },
				};
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.fire(Locator.attr("data-branch-name", "topic"), "contextmenu", {
						x: 80,
						y: 120,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", { name: "Merge topic into main" }),
					)
					.expectExact(MergeBranch)
					.fail(MergeBranch, gitError)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-gate",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(Locator.text("Merge topic"))
					.toExist()
					.expect(Locator.text(gitError.message))
					.toExist()
					.expectNone();
			}),
	);

	it.effect(
		"starts an interactive rebase from an ancestor of HEAD, opens the editor, runs on confirm, and surfaces merge-commit refusals without retrying (AC-058, AC-059, AC-060, AC-071, AC-093)",
		() =>
			Effect.gen(function* () {
				const snapshot = makeSnapshot();
				const scene = yield* loadGraphScene("repo-irebase", snapshot);

				// Non-ancestor commit (TOPIC_HASH) does NOT offer interactive rebase.
				scene
					.fire(Locator.attr("data-commit-hash", TOPIC_HASH), "contextmenu", {
						x: 90,
						y: 120,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(Locator.attr("data-branch-action", "interactive-rebase"))
					.toBeAbsent()
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true });

				// Ancestor commit (BASE_HASH) offers Interactive rebase; disabled while another operation runs (AC-071).
				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-irebase": "commit" },
					})
					.fire(Locator.attr("data-commit-hash", BASE_HASH), "contextmenu", {
						x: 90,
						y: 180,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(
						HtmlLocator.role("menuitem", {
							name: `Interactive rebase from ${BASE_HASH.slice(0, 7)}\u2026`,
						}),
					)
					.toBeDisabled()
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true });

				// Clear gate -> click Interactive rebase -> inspect refuses merge commit -> shown in error surface, not retried (AC-060, AC-093).
				const mergeRefusal: CommandError = {
					message:
						"Cannot interactively rebase from 1111111 because the range contains 1 merge commit, and Canopy does not support rebasing across merge commits.",
					output: "",
					command: null,
					exitCode: null,
					failureClass: { kind: "Other" },
				};
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.fire(Locator.attr("data-commit-hash", BASE_HASH), "contextmenu", {
						x: 90,
						y: 180,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", {
							name: `Interactive rebase from ${BASE_HASH.slice(0, 7)}\u2026`,
						}),
					)
					.expectExact(InspectInteractiveRebase)
					.fail(InspectInteractiveRebase, mergeRefusal)
					.expect(Locator.text(mergeRefusal.message))
					.toExist()
					.expectNone();

				// Inspect succeeds -> InteractiveRebaseDialog opens -> confirm runs StartInteractiveRebase and reloads.
				const interactivePlan: InteractiveRebasePlan = {
					branch: "main",
					branchRef: "refs/heads/main",
					headOid: MAIN_HASH,
					baseOid: BASE_HASH,
					baseShortOid: BASE_HASH.slice(0, 7),
					baseSubject: "Initial commit",
					commits: [
						{
							oid: MAIN_HASH,
							shortOid: MAIN_HASH.slice(0, 7),
							subject: "Main work",
							message: "Main work",
							authorName: "Ada Lovelace",
						},
					],
					upstream: "origin/main",
					upstreamCommitCount: 1,
				};
				// Inspect succeeds -> InteractiveRebaseDialog opens -> failure retains dialog & shows error without retrying -> retry succeeds and closes.
				const startFailure: CommandError = {
					message: "error: cannot rebase: You have unstaged changes.",
					output: "error: cannot rebase: You have unstaged changes.",
					command: `git rebase -i ${BASE_HASH}`,
					exitCode: 1,
					failureClass: { kind: "Other" },
				};
				scene
					.fire(Locator.attr("data-commit-hash", BASE_HASH), "contextmenu", {
						x: 90,
						y: 180,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", {
							name: `Interactive rebase from ${BASE_HASH.slice(0, 7)}\u2026`,
						}),
					)
					.expectExact(InspectInteractiveRebase)
					.resolve(InspectInteractiveRebase, interactivePlan)
					.expectNone()
					.childEmit(
						InteractiveRebaseDialog,
						"interactive-rebase-dialog-1",
						InteractiveRebaseDialogEvents.Confirmed({
							baseOid: BASE_HASH,
							expectedBranchRef: "refs/heads/main",
							expectedHeadOid: MAIN_HASH,
							expectedUpstreamCommitCount: 1,
							entries: [
								{
									oid: MAIN_HASH,
									action: "reword",
									message: "Reworded main work",
								},
							],
						}),
					)
					.expectExact(StartInteractiveRebase)
					.fail(StartInteractiveRebase, startFailure)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-irebase",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expectNone()
					// Same dialog key stays mounted so the user's edited plan is retained; confirming again succeeds.
					.childEmit(
						InteractiveRebaseDialog,
						"interactive-rebase-dialog-1",
						InteractiveRebaseDialogEvents.Confirmed({
							baseOid: BASE_HASH,
							expectedBranchRef: "refs/heads/main",
							expectedHeadOid: MAIN_HASH,
							expectedUpstreamCommitCount: 1,
							entries: [
								{
									oid: MAIN_HASH,
									action: "reword",
									message: "Reworded main work",
								},
							],
						}),
					)
					.expectExact(StartInteractiveRebase)
					.resolve(StartInteractiveRebase, {
						operation: "rebase",
						command: `git rebase -i --no-autosquash --no-rebase-merges --no-update-refs --end-of-options ${BASE_HASH}`,
						outcome: { kind: "completed" },
						notice: null,
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-irebase",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					);

				// Two overlapping inspections: resolving the second first and failing the stale first leaves state untouched.
				scene
					.fire(Locator.attr("data-commit-hash", BASE_HASH), "contextmenu", {
						x: 90,
						y: 180,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", {
							name: `Interactive rebase from ${BASE_HASH.slice(0, 7)}\u2026`,
						}),
					)
					.expectExact(InspectInteractiveRebase)
					.keepPending(InspectInteractiveRebase)
					.fire(Locator.attr("data-commit-hash", BASE_HASH), "contextmenu", {
						x: 90,
						y: 180,
					})
					.expectDefaultPrevented()
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", {
							name: `Interactive rebase from ${BASE_HASH.slice(0, 7)}\u2026`,
						}),
					)
					.fail(InspectInteractiveRebase, mergeRefusal)
					.expect(Locator.text(mergeRefusal.message))
					.toBeAbsent()
					.resolve(InspectInteractiveRebase, interactivePlan)
					.childEmit(
						InteractiveRebaseDialog,
						"interactive-rebase-dialog-2",
						InteractiveRebaseDialogEvents.Closed(),
					)
					.expectNone();
			}),
	);
});
