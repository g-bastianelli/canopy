import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import type { CommandError } from "../ipc/bindings";
import {
	DeleteBranchDialogEvents,
	DeleteBranchDialogMessage,
	DeleteBranchDialogNoDeps,
	InspectLocalBranchDelete,
} from "./delete-branch-dialog";

describe("DeleteBranchDialog", () => {
	it.effect(
		"states unreachable commit counts and emits Confirmed only when confirmed (AC-036)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(DeleteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					branchName: "feat/unmerged",
					initialPlan: null,
					confirmationChanged: false,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("status"))
					.toHaveText("Checking feat/unmerged\u2026")
					.expectExact(
						InspectLocalBranchDelete.make({
							repositoryId: "repo-1",
							branchName: "feat/unmerged",
						}),
					)
					.resolve(
						InspectLocalBranchDelete,
						DeleteBranchDialogMessage.SucceededInspect({
							plan: {
								kind: "confirm",
								branch: "feat/unmerged",
								tipHash: "1111111111111111111111111111111111111111",
								unreachableCommitCount: 3,
							},
						}),
					)
					.expect(HtmlLocator.role("dialog", { name: "Delete feat/unmerged?" }))
					.toExist()
					.expect(Locator.className("branch-dialog-warning"))
					.toHaveText(
						/3 commits will no longer be reachable from any branch, tag, or remote-tracking ref\./u,
					)
					.click(HtmlLocator.role("button", { name: "Delete feat/unmerged" }))
					.emitted(
						DeleteBranchDialogEvents.Confirmed({
							branchName: "feat/unmerged",
							expectedTipHash: "1111111111111111111111111111111111111111",
							expectedUnreachableCommitCount: 3,
						}),
					);
			}),
	);

	it.effect(
		"uses singular copy for 1 unreachable commit and non-warning copy for 0 (AC-036)",
		() =>
			Effect.gen(function* () {
				const singleScene = yield* HtmlScene.make(DeleteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					branchName: "feat/one",
					initialPlan: {
						kind: "confirm",
						branch: "feat/one",
						tipHash: "2222222222222222222222222222222222222222",
						unreachableCommitCount: 1,
					},
					confirmationChanged: true,
				});

				singleScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(Locator.className("branch-dialog-warning"))
					.toHaveCount(2)
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(DeleteBranchDialogEvents.Closed());

				const mergedScene = yield* HtmlScene.make(DeleteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					branchName: "feat/merged",
					initialPlan: {
						kind: "confirm",
						branch: "feat/merged",
						tipHash: "3333333333333333333333333333333333333333",
						unreachableCommitCount: 0,
					},
					confirmationChanged: false,
				});

				mergedScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(Locator.className("branch-dialog-warning"))
					.toHaveCount(0)
					.expect(Locator.className("branch-dialog-copy"))
					.toHaveText(
						"All commits on feat/merged are reachable from another branch, tag, or remote-tracking ref.",
					);
			}),
	);

	it.effect(
		"refuses current branch and worktree branches, offering Open in Paradev when matched (AC-037)",
		() =>
			Effect.gen(function* () {
				const currentScene = yield* HtmlScene.make(DeleteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					branchName: "main",
					initialPlan: {
						kind: "refusedCurrentBranch",
						branch: "main",
					},
					confirmationChanged: false,
				});

				currentScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("dialog", { name: "Cannot delete main" }))
					.toExist()
					.expect(Locator.className("branch-dialog-copy"))
					.toHaveText(/current branch/u)
					.click(HtmlLocator.role("button", { name: "Close" }))
					.emitted(DeleteBranchDialogEvents.Closed());

				const paradevScene = yield* HtmlScene.make(DeleteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					branchName: "feat/wt",
					initialPlan: {
						kind: "refusedCheckedOutInWorktree",
						branch: "feat/wt",
						worktreeName: "wt-feature",
						worktreePath: "/repos/wt-feature",
						worktreeIsMissing: false,
						paradevWorkspace: {
							id: "ws-1",
							worktreePath: "/repos/wt-feature",
							branch: "feat/wt",
							url: "paradev://v2-workspace/ws-1",
						},
						worktreeDelete: null,
					},
					confirmationChanged: false,
				});

				paradevScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("dialog", { name: "Cannot delete feat/wt" }))
					.toExist()
					.click(HtmlLocator.role("button", { name: "Open in Paradev" }))
					.emitted(
						DeleteBranchDialogEvents.RequestedOpenWorktree({
							worktree: {
								destination: "paradev",
								name: "wt-feature",
								path: "/repos/wt-feature",
								isMissing: false,
								missingReason: null,
							},
						}),
					);

				const noParadevScene = yield* HtmlScene.make(DeleteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					branchName: "feat/wt",
					initialPlan: {
						kind: "refusedCheckedOutInWorktree",
						branch: "feat/wt",
						worktreeName: "wt-feature",
						worktreePath: "/repos/wt-feature",
						worktreeIsMissing: false,
						paradevWorkspace: null,
						worktreeDelete: null,
					},
					confirmationChanged: false,
				});

				noParadevScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("button", { name: "Open in Paradev" }))
					.toHaveCount(0);
			}),
	);

	it.effect(
		"offers the backend's worktree deletion, warning about both losses, and sends it back unchanged",
		() =>
			Effect.gen(function* () {
				const paradevOffer = {
					worktreePath: "/repos/wt-feature",
					paradevWorkspaceId: "ws-1",
					tipHash: "5555555555555555555555555555555555555555",
					unreachableCommitCount: 2,
				};
				const worktreePlan = {
					kind: "refusedCheckedOutInWorktree",
					branch: "feat/wt",
					worktreeName: "wt-feature",
					worktreePath: "/repos/wt-feature",
					worktreeIsMissing: false,
					paradevWorkspace: {
						id: "ws-1",
						worktreePath: "/repos/wt-feature",
						branch: "feat/wt",
						url: null,
					},
					worktreeDelete: paradevOffer,
				} as const;

				const paradevScene = yield* HtmlScene.make(DeleteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					branchName: "feat/wt",
					initialPlan: worktreePlan,
					confirmationChanged: false,
				});
				paradevScene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "fetch" },
					})
					.expect(
						HtmlLocator.role("dialog", {
							name: "Delete feat/wt and its Paradev workspace?",
						}),
					)
					.toExist()
					.expect(Locator.className("branch-dialog-warning"))
					.toHaveText(
						/Everything in the Paradev workspace folder is deleted: uncommitted changes, ignored files.*2 commits will no longer be reachable from any branch, tag, or remote-tracking ref\./u,
					)
					.expect(
						HtmlLocator.role("button", {
							name: "Delete Paradev workspace and branch",
						}),
					)
					.toBeDisabled()
					.shared(OperationStateKey, { runningByRepository: {} })
					.click(
						HtmlLocator.role("button", {
							name: "Delete Paradev workspace and branch",
						}),
					)
					.emitted(
						DeleteBranchDialogEvents.ConfirmedDeleteWorktree({
							branchName: "feat/wt",
							offer: paradevOffer,
						}),
					);

				const plainOffer = {
					...paradevOffer,
					paradevWorkspaceId: null,
					unreachableCommitCount: 0,
				};
				const plainScene = yield* HtmlScene.make(DeleteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					branchName: "feat/wt",
					initialPlan: {
						...worktreePlan,
						paradevWorkspace: null,
						worktreeDelete: plainOffer,
					},
					confirmationChanged: false,
				});
				plainScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(
						HtmlLocator.role("dialog", {
							name: "Delete feat/wt and its worktree?",
						}),
					)
					.toExist()
					.expect(Locator.className("branch-dialog-warning"))
					.toHaveText(
						/All commits on feat\/wt are reachable from another branch, tag, or remote-tracking ref\./u,
					)
					.click(
						HtmlLocator.role("button", { name: "Delete worktree and branch" }),
					)
					.emitted(
						DeleteBranchDialogEvents.ConfirmedDeleteWorktree({
							branchName: "feat/wt",
							offer: plainOffer,
						}),
					);
			}),
	);

	it.effect(
		"gates delete confirmation while busy and surfaces inspect errors without retry (AC-071, AC-093)",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(DeleteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					branchName: "feat/a",
					initialPlan: {
						kind: "confirm",
						branch: "feat/a",
						tipHash: "4444444444444444444444444444444444444444",
						unreachableCommitCount: 0,
					},
					confirmationChanged: false,
				});

				story
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "fetch" },
					})
					.send(DeleteBranchDialogMessage.ClickedConfirmDelete())
					.expectNone()
					.shared(OperationStateKey, { runningByRepository: {} })
					.send(DeleteBranchDialogMessage.ClickedConfirmDelete())
					.emitted(
						DeleteBranchDialogEvents.Confirmed({
							branchName: "feat/a",
							expectedTipHash: "4444444444444444444444444444444444444444",
							expectedUnreachableCommitCount: 0,
						}),
					);

				const errScene = yield* HtmlScene.make(DeleteBranchDialogNoDeps, {
					repositoryId: "repo-1",
					branchName: "feat/a",
					initialPlan: null,
					confirmationChanged: false,
				});
				const err: CommandError = {
					message: "Could not inspect branch",
					output: "fatal: bad ref",
					command: "git rev-list --count refs/heads/feat/a",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				errScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectExact(
						InspectLocalBranchDelete.make({
							repositoryId: "repo-1",
							branchName: "feat/a",
						}),
					)
					.resolve(
						InspectLocalBranchDelete,
						DeleteBranchDialogMessage.FailedInspect({ error: err }),
					)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/fatal: bad ref/u)
					.click(HtmlLocator.role("button", { name: "Close" }))
					.emitted(DeleteBranchDialogEvents.Closed());
			}),
	);
});
