import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import {
	AbortOperationDialog,
	AbortOperationDialogEvents,
} from "./abort-operation-dialog";

describe("AbortOperationDialog", () => {
	it.effect(
		"warns that conflict resolutions in progress will be lost and emits Confirmed or Closed (AC-063)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(AbortOperationDialog, {
					repositoryId: "repo-1",
					operation: "rebase",
					operationIdentity: "rebase-merge:1:4:abc",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("dialog", { name: "Abort rebase?" }))
					.toExist()
					.expect(Locator.text("Conflict resolutions in progress will be lost"))
					.toExist()
					.expect(
						Locator.text(
							"All conflict resolutions, staged changes, and unstaged edits to tracked files made during this rebase will be discarded.",
						),
					)
					.toExist()
					.expect(
						Locator.text(
							"Aborting restores the repository to its state before the rebase started.",
						),
					)
					.toExist()
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(AbortOperationDialogEvents.Closed())
					.click(HtmlLocator.role("button", { name: "Abort rebase" }))
					.emitted(
						AbortOperationDialogEvents.Confirmed({
							operation: "rebase",
							operationIdentity: "rebase-merge:1:4:abc",
						}),
					);
			}),
	);

	it.effect(
		"omits tracked-unstaged warning for non-rebase operations and disables confirm while busy (AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(AbortOperationDialog, {
					repositoryId: "repo-1",
					operation: "cherryPick",
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "continue cherry-pick" },
					})
					.expect(
						Locator.text(
							"All conflict resolutions and staged changes made during this cherry-pick will be discarded.",
						),
					)
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Abort cherry-pick" }))
					.toBeDisabled();
			}),
	);
});
