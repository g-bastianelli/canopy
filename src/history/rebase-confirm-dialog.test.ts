import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import type { RebasePlan } from "../ipc/bindings";
import {
	RebaseConfirmDialog,
	RebaseConfirmDialogEvents,
} from "./rebase-confirm-dialog";

const plan: RebasePlan = {
	branch: "topic",
	branchRef: "refs/heads/topic",
	onto: "main",
	ontoRef: "refs/heads/main",
	headOid: "a".repeat(40),
	ontoOid: "b".repeat(40),
	replayedCommitCount: 4,
	mergeCommitCount: 1,
	skippedCommitCount: 1,
	upstream: "origin/topic",
	upstreamCommitCount: 2,
};

describe("RebaseConfirmDialog", () => {
	it.effect(
		"warns that merge commits are dropped, patch-equivalent commits skipped, and force push needed, then emits Confirmed or Closed (AC-091, AC-061)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RebaseConfirmDialog, {
					repositoryId: "repo-1",
					plan,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(
						HtmlLocator.role("dialog", { name: "Rebase topic onto main?" }),
					)
					.toExist()
					.expect(
						Locator.text("4 commits of topic will be replayed on top of main."),
					)
					.toExist()
					.expect(Locator.attr("data-warning", "merge-commits"))
					.toHaveText(
						"Merge commits will be dropped1 merge commit will not be kept: its commits are replayed in a line instead.",
					)
					.expect(Locator.attr("data-warning", "skipped-commits"))
					.toHaveText(
						"Patch-equivalent commits will be skipped1 commit already matches changes on main and will be dropped during the rebase.",
					)
					.expect(Locator.attr("data-warning", "force-push"))
					.toHaveText(
						"Force push needed afterward2 commits to rewrite are already on origin/topic. Updating it after the rebase needs a force push with lease.",
					)
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(RebaseConfirmDialogEvents.Closed())
					.click(HtmlLocator.role("button", { name: "Rebase topic" }))
					.emitted(
						RebaseConfirmDialogEvents.Confirmed({
							ontoRef: "refs/heads/main",
							onto: "main",
							expectedBranchRef: "refs/heads/topic",
							expectedHeadOid: plan.headOid,
							expectedOntoOid: plan.ontoOid,
							expectedUpstreamCommitCount: 2,
						}),
					);
			}),
	);

	it.effect(
		"shows only the warnings that apply and disables the rebase while an operation runs (AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RebaseConfirmDialog, {
					repositoryId: "repo-1",
					plan: { ...plan, mergeCommitCount: 0, skippedCommitCount: 0 },
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(Locator.attr("data-warning", "merge-commits"))
					.toBeAbsent()
					.expect(Locator.attr("data-warning", "skipped-commits"))
					.toBeAbsent()
					.expect(Locator.attr("data-warning", "force-push"))
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Rebase topic" }))
					.toBeDisabled();
			}),
	);
});
