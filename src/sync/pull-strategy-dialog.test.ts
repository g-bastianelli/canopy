import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import {
	PullStrategyDialog,
	PullStrategyDialogEvents,
} from "./pull-strategy-dialog";

describe("PullStrategyDialog (AC-042, AC-087, AC-071)", () => {
	it.effect(
		"explains one-shot divergence choice and emits SelectedStrategy for rebase or merge",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(PullStrategyDialog, {
					repositoryId: "repo-1",
					branch: "main",
					branchIdentity: "6d61696e",
					upstream: "origin/main",
					upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
					ahead: 2,
					behind: 1,
					pending: false,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(
						HtmlLocator.role("heading", {
							name: "Choose how to pull origin/main into main",
						}),
					)
					.toExist()
					.expect(Locator.className("branch-dialog-copy"))
					.toHaveText(/2 commits ahead.*1 commit ahead/u)
					.expect(Locator.className("branch-dialog-copy-muted"))
					.toHaveText(/will not change repository configuration/u)
					.click(HtmlLocator.role("button", { name: "Pull with rebase" }))
					.emitted(
						PullStrategyDialogEvents.SelectedStrategy({
							strategy: "rebase",
							branchIdentity: "6d61696e",
							upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						}),
					)
					.click(HtmlLocator.role("button", { name: "Pull with merge" }))
					.emitted(
						PullStrategyDialogEvents.SelectedStrategy({
							strategy: "merge",
							branchIdentity: "6d61696e",
							upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						}),
					);
			}),
	);

	it.effect(
		"disables both strategy buttons while an operation holds the tab lock and emits Closed on Cancel",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(PullStrategyDialog, {
					repositoryId: "repo-1",
					branch: "main",
					branchIdentity: "6d61696e",
					upstream: "origin/main",
					upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
					ahead: 1,
					behind: 1,
					pending: false,
				});

				const rebaseBtn = HtmlLocator.role("button", {
					name: "Pull with rebase",
				});
				const mergeBtn = HtmlLocator.role("button", {
					name: "Pull with merge",
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(rebaseBtn)
					.toBeDisabled(true)
					.expect(mergeBtn)
					.toBeDisabled(true)
					.expect(rebaseBtn)
					.toHaveAttribute("title", "Unavailable while commit is running")
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(rebaseBtn)
					.toBeDisabled(false)
					.expect(mergeBtn)
					.toBeDisabled(false)
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(PullStrategyDialogEvents.Closed());
			}),
	);
});
