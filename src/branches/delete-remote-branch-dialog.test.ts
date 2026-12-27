import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import type { CommandError, PullRequestLookupResult } from "../ipc/bindings";
import {
	EMPTY_PULL_REQUEST_STATE,
	PullRequestStateKey,
} from "../pull-requests";
import {
	DeleteRemoteBranchDialogEvents,
	DeleteRemoteBranchDialogMessage,
	DeleteRemoteBranchDialogNoDeps,
	InspectRemoteBranchDelete,
} from "./delete-remote-branch-dialog";

describe("DeleteRemoteBranchDialog", () => {
	it.effect(
		"names remote and branch, warns deletion is for everyone, counts unique commits, and emits Confirmed only on confirm (AC-104)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(DeleteRemoteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					remote: "origin",
					branch: "feat/remote",
					initialPlan: null,
					confirmationChanged: false,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expect(HtmlLocator.role("status"))
					.toHaveText("Checking origin/feat/remote\u2026")
					.expectExact(
						InspectRemoteBranchDelete.make({
							repositoryId: "repo-1",
							remote: "origin",
							branch: "feat/remote",
						}),
					)
					.resolve(
						InspectRemoteBranchDelete,
						DeleteRemoteBranchDialogMessage.SucceededInspect({
							plan: {
								kind: "confirm",
								remote: "origin",
								branch: "feat/remote",
								remoteBranch: "feat/remote",
								tipHash: "1111111111111111111111111111111111111111",
								unreachableCommitCount: 3,
							},
						}),
					)
					.expect(
						HtmlLocator.role("dialog", { name: "Delete origin/feat/remote?" }),
					)
					.toExist()
					.expect(Locator.className("branch-dialog-copy"))
					.toHaveText(
						"This deletes branch feat/remote on remote origin for everyone. Local branches are not changed.",
					)
					.expect(Locator.className("branch-dialog-warning"))
					.toHaveText(
						/3 commits will no longer be reachable from any other branch, tag, or remote-tracking ref\./u,
					)
					.expect(Locator.attr("data-pr-close-warning", "true"))
					.toBeAbsent()
					.click(
						HtmlLocator.role("button", { name: "Delete origin/feat/remote" }),
					)
					.emitted(
						DeleteRemoteBranchDialogEvents.Confirmed({
							remote: "origin",
							branch: "feat/remote",
							expectedRemoteBranch: "feat/remote",
							expectedTipHash: "1111111111111111111111111111111111111111",
							expectedUnreachableCommitCount: 3,
						}),
					);
			}),
	);

	it.effect(
		"states that open or draft PR will be closed and omits PR warning for merged/closed/other remotes (AC-104)",
		() =>
			Effect.gen(function* () {
				const lookup: PullRequestLookupResult = {
					status: "ready",
					avatarsByEmail: {},
					remoteName: "origin",
					owner: "g-bastianelli",
					repo: "canopy",
					byBranch: {
						"feat/open": {
							number: 42,
							state: "open",
							headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							updatedAt: "2026-12-10T10:00:00Z",
							url: "https://github.com/g-bastianelli/canopy/pull/42",
						},
						"feat/draft": {
							number: 43,
							state: "draft",
							headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
							updatedAt: "2026-12-10T10:00:00Z",
							url: "https://github.com/g-bastianelli/canopy/pull/43",
						},
						"feat/merged": {
							number: 44,
							state: "merged",
							headRefOid: "cccccccccccccccccccccccccccccccccccccccc",
							updatedAt: "2026-12-10T10:00:00Z",
							url: "https://github.com/g-bastianelli/canopy/pull/44",
						},
					},
					badgesByRef: {},
				};
				const prState = {
					byRepository: {
						"repo-1": {
							result: lookup,
							requestedRevision: 1,
							appliedRevision: 1,
						},
					},
				};

				const openPrScene = yield* HtmlScene.make(
					DeleteRemoteBranchDialogNoDeps,
					{
						repositoryId: "repo-1",
						remote: "origin",
						branch: "feat/open",
						initialPlan: {
							kind: "confirm",
							remote: "origin",
							branch: "feat/open",
							remoteBranch: "feat/open",
							tipHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							unreachableCommitCount: 1,
						},
						confirmationChanged: true,
					},
				);
				openPrScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, prState)
					.expect(Locator.className("branch-dialog-warning"))
					.toHaveCount(3)
					.expect(Locator.attr("data-pr-close-warning", "true"))
					.toHaveText(/Pull request #42 will be closed/u)
					.expect(Locator.attr("data-pr-close-warning", "true"))
					.toHaveText(/open pull request #42/u)
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(DeleteRemoteBranchDialogEvents.Closed());

				const draftPrScene = yield* HtmlScene.make(
					DeleteRemoteBranchDialogNoDeps,
					{
						repositoryId: "repo-1",
						remote: "origin",
						branch: "feat/draft",
						initialPlan: {
							kind: "confirm",
							remote: "origin",
							branch: "feat/draft",
							remoteBranch: "feat/draft",
							tipHash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
							unreachableCommitCount: 0,
						},
						confirmationChanged: false,
					},
				);
				draftPrScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, prState)
					.expect(Locator.className("branch-dialog-copy-muted"))
					.toHaveText(
						"0 commits are unique to origin/feat/draft; all of its commits are reachable from another branch, tag, or remote-tracking ref.",
					)
					.expect(Locator.attr("data-pr-close-warning", "true"))
					.toHaveText(/draft pull request #43/u);

				const mergedPrScene = yield* HtmlScene.make(
					DeleteRemoteBranchDialogNoDeps,
					{
						repositoryId: "repo-1",
						remote: "origin",
						branch: "feat/merged",
						initialPlan: {
							kind: "confirm",
							remote: "origin",
							branch: "feat/merged",
							remoteBranch: "feat/merged",
							tipHash: "cccccccccccccccccccccccccccccccccccccccc",
							unreachableCommitCount: 0,
						},
						confirmationChanged: false,
					},
				);
				mergedPrScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, prState)
					.expect(Locator.attr("data-pr-close-warning", "true"))
					.toBeAbsent();

				const otherRemoteScene = yield* HtmlScene.make(
					DeleteRemoteBranchDialogNoDeps,
					{
						repositoryId: "repo-1",
						remote: "upstream",
						branch: "feat/open",
						initialPlan: {
							kind: "confirm",
							remote: "upstream",
							branch: "feat/open",
							remoteBranch: "feat/open",
							tipHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							unreachableCommitCount: 0,
						},
						confirmationChanged: false,
					},
				);
				otherRemoteScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, prState)
					.expect(Locator.attr("data-pr-close-warning", "true"))
					.toBeAbsent();

				// Custom fetch refspec alias (`origin/stable` -> remote branch `feat/open`) confirms `feat/open` and detects its PR.
				const mappedAliasScene = yield* HtmlScene.make(
					DeleteRemoteBranchDialogNoDeps,
					{
						repositoryId: "repo-1",
						remote: "origin",
						branch: "stable",
						initialPlan: {
							kind: "confirm",
							remote: "origin",
							branch: "stable",
							remoteBranch: "feat/open",
							tipHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							unreachableCommitCount: 0,
						},
						confirmationChanged: false,
					},
				);
				mappedAliasScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, prState)
					.expect(
						HtmlLocator.role("dialog", { name: "Delete origin/feat/open?" }),
					)
					.toExist()
					.expect(Locator.className("branch-dialog-copy"))
					.toHaveText(
						"This deletes branch feat/open on remote origin (tracked locally as origin/stable) for everyone. Local branches are not changed.",
					)
					.expect(Locator.attr("data-pr-close-warning", "true"))
					.toHaveText(/open pull request #42/u)
					.click(
						HtmlLocator.role("button", { name: "Delete origin/feat/open" }),
					)
					.emitted(
						DeleteRemoteBranchDialogEvents.Confirmed({
							remote: "origin",
							branch: "stable",
							expectedRemoteBranch: "feat/open",
							expectedTipHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							expectedUnreachableCommitCount: 0,
						}),
					);
			}),
	);

	it.effect(
		"states why the remote default branch cannot be deleted (AC-106)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(DeleteRemoteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					remote: "origin",
					branch: "main",
					initialPlan: {
						kind: "refusedDefaultBranch",
						remote: "origin",
						branch: "main",
					},
					confirmationChanged: false,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expect(
						HtmlLocator.role("dialog", { name: "Cannot delete origin/main" }),
					)
					.toExist()
					.expect(Locator.className("branch-dialog-copy"))
					.toHaveText(
						"origin/main is the default branch of origin and cannot be deleted from Canopy.",
					)
					.click(HtmlLocator.role("button", { name: "Close" }))
					.emitted(DeleteRemoteBranchDialogEvents.Closed());
			}),
	);

	it.effect(
		"gates delete confirmation while busy and surfaces inspect errors without retry (AC-071, AC-093)",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(DeleteRemoteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					remote: "origin",
					branch: "feat/a",
					initialPlan: {
						kind: "confirm",
						remote: "origin",
						branch: "feat/a",
						remoteBranch: "feat/a",
						tipHash: "4444444444444444444444444444444444444444",
						unreachableCommitCount: 0,
					},
					confirmationChanged: false,
				});

				story
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.send(DeleteRemoteBranchDialogMessage.ClickedConfirmDelete())
					.expectNone()
					.shared(OperationStateKey, { runningByRepository: {} })
					.send(DeleteRemoteBranchDialogMessage.ClickedConfirmDelete())
					.emitted(
						DeleteRemoteBranchDialogEvents.Confirmed({
							remote: "origin",
							branch: "feat/a",
							expectedRemoteBranch: "feat/a",
							expectedTipHash: "4444444444444444444444444444444444444444",
							expectedUnreachableCommitCount: 0,
						}),
					);

				const errScene = yield* HtmlScene.make(DeleteRemoteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					remote: "origin",
					branch: "feat/a",
					initialPlan: null,
					confirmationChanged: false,
				});
				const err: CommandError = {
					message: "Could not inspect remote branch",
					output: "fatal: bad ref",
					command: "git rev-list --count refs/remotes/origin/feat/a",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				errScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						InspectRemoteBranchDelete.make({
							repositoryId: "repo-1",
							remote: "origin",
							branch: "feat/a",
						}),
					)
					.resolve(
						InspectRemoteBranchDelete,
						DeleteRemoteBranchDialogMessage.FailedInspect({ error: err }),
					)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/fatal: bad ref/u)
					.click(HtmlLocator.role("button", { name: "Close" }))
					.emitted(DeleteRemoteBranchDialogEvents.Closed());
			}),
	);
});
