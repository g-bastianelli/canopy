import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import type { InteractiveRebasePlan } from "../ipc/bindings";
import {
	InteractiveRebaseDialog,
	InteractiveRebaseDialogEvents,
} from "./interactive-rebase-dialog";

const BASE = "0".repeat(40);
const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);

function makePlan(
	overrides: Partial<InteractiveRebasePlan> = {},
): InteractiveRebasePlan {
	return {
		branch: "feature/rebase",
		branchRef: "refs/heads/feature/rebase",
		headOid: C3,
		baseOid: BASE,
		baseShortOid: "0000000",
		baseSubject: "Base commit",
		commits: [
			{
				oid: C1,
				shortOid: "1111111",
				subject: "First work",
				message: "First work\n\nBody one",
				authorName: "Ada Lovelace",
			},
			{
				oid: C2,
				shortOid: "2222222",
				subject: "Second work",
				message: "Second work",
				authorName: "Ada Lovelace",
			},
			{
				oid: C3,
				shortOid: "3333333",
				subject: "Third work",
				message: "Third work",
				authorName: "Ada Lovelace",
			},
		],
		upstream: null,
		upstreamCommitCount: 0,
		...overrides,
	};
}

describe("InteractiveRebaseDialog", () => {
	it.effect(
		"reorders commits, edits reword and prefilled squash messages, and emits the confirmed todo list (AC-058, AC-090)",
		() =>
			Effect.gen(function* () {
				const plan = makePlan();
				const scene = yield* HtmlScene.make(InteractiveRebaseDialog, {
					repositoryId: "repo-1",
					plan,
					submitting: false,
					submitError: null,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(Locator.attr("data-warning", "force-push"))
					.toBeAbsent()
					// Move C3 up above C2 -> order becomes [C1, C3, C2].
					.click(HtmlLocator.role("button", { name: "Move 3333333 up" }))
					// Set C1 to reword and edit its message.
					.change(Locator.attr("data-rebase-action-select", C1), "reword")
					.expect(Locator.attr("data-rebase-reword-message", C1))
					.toHaveValue("First work\n\nBody one")
					.type(
						Locator.attr("data-rebase-reword-message", C1),
						"Reworded first",
					)
					// Set C3 to squash -> prefilled with Reworded first + Third work in list order.
					.change(Locator.attr("data-rebase-action-select", C3), "squash")
					.expect(Locator.attr("data-rebase-squash-message", C1))
					.toHaveValue("Reworded first\n\nThird work")
					.type(
						Locator.attr("data-rebase-squash-message", C1),
						"Combined first and third",
					)
					// Drop C2.
					.change(Locator.attr("data-rebase-action-select", C2), "drop")
					.click(HtmlLocator.role("button", { name: "Start rebase" }))
					.emitted(
						InteractiveRebaseDialogEvents.Confirmed({
							baseOid: BASE,
							expectedBranchRef: plan.branchRef,
							expectedHeadOid: C3,
							expectedUpstreamCommitCount: 0,
							entries: [
								{ oid: C1, action: "reword", message: "Reworded first" },
								{
									oid: C3,
									action: "squash",
									message: "Combined first and third",
								},
								{ oid: C2, action: "drop", message: null },
							],
						}),
					);
			}),
	);

	it.effect(
		"disables Start with the reason when the first entry is squash or fixup (AC-088)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(InteractiveRebaseDialog, {
					repositoryId: "repo-1",
					plan: makePlan(),
					submitting: false,
					submitError: null,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.change(Locator.attr("data-rebase-action-select", C1), "squash")
					.expect(HtmlLocator.role("button", { name: "Start rebase" }))
					.toBeDisabled()
					.expect(Locator.attr("data-reason", "interactive-rebase-invalid"))
					.toHaveText(
						"The first commit has no earlier commit to be combined with.",
					)
					.change(Locator.attr("data-rebase-action-select", C1), "fixup")
					.expect(HtmlLocator.role("button", { name: "Start rebase" }))
					.toBeDisabled()
					.expect(Locator.attr("data-reason", "interactive-rebase-invalid"))
					.toHaveText(
						"The first commit has no earlier commit to be combined with.",
					)
					.change(Locator.attr("data-rebase-action-select", C1), "pick")
					.expect(HtmlLocator.role("button", { name: "Start rebase" }))
					.toBeDisabled(false);
			}),
	);

	it.effect(
		"warns before rewriting pushed commits and disables Start while another operation runs (AC-061, AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(InteractiveRebaseDialog, {
					repositoryId: "repo-1",
					plan: makePlan({
						upstream: "origin/feature/rebase",
						upstreamCommitCount: 2,
					}),
					submitting: false,
					submitError: null,
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(Locator.attr("data-warning", "force-push"))
					.toHaveText(/Force push needed afterward/u)
					.expect(Locator.attr("data-warning", "force-push"))
					.toHaveText(/origin\/feature\/rebase/u)
					.expect(HtmlLocator.role("button", { name: "Start rebase" }))
					.toBeDisabled()
					.expect(Locator.attr("data-reason", "interactive-rebase-busy"))
					.toHaveText(/commit/u)
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("button", { name: "Start rebase" }))
					.toBeDisabled(false)
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(InteractiveRebaseDialogEvents.Closed());
			}),
	);
});
