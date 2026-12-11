import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import {
	SkipOperationDialog,
	SkipOperationDialogEvents,
} from "./skip-operation-dialog";

describe("SkipOperationDialog", () => {
	it.effect(
		"confirms dropping the current commit with operation identity and handles Cancel",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(SkipOperationDialog, {
					repositoryId: "repo-1",
					operation: "rebase",
					operationIdentity: "rebase-merge:2:5:def",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("dialog", { name: "Skip current commit?" }))
					.toExist()
					.expect(Locator.text("The current commit will be dropped"))
					.toExist()
					.expect(
						Locator.text(
							"Dropping this commit removes it from the rebase and continues with the remaining commits.",
						),
					)
					.toExist()
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(SkipOperationDialogEvents.Closed())
					.click(HtmlLocator.role("button", { name: "Skip commit" }))
					.emitted(
						SkipOperationDialogEvents.Confirmed({
							operation: "rebase",
							operationIdentity: "rebase-merge:2:5:def",
						}),
					);
			}),
	);

	it.effect(
		"confirms dropping an empty rebase commit when triggered via Continue",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(SkipOperationDialog, {
					repositoryId: "repo-1",
					operation: "rebase",
					operationIdentity: "rebase-merge:1:2:abc",
					confirmContinueEmpty: true,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(
						HtmlLocator.role("dialog", { name: "Continue with empty commit?" }),
					)
					.toExist()
					.click(
						HtmlLocator.role("button", { name: "Drop commit and continue" }),
					)
					.emitted(
						SkipOperationDialogEvents.Confirmed({
							operation: "rebase",
							operationIdentity: "rebase-merge:1:2:abc",
						}),
					);
			}),
	);

	it.effect(
		"disables Skip commit while an operation is running in the tab (AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(SkipOperationDialog, {
					repositoryId: "repo-1",
					operation: "cherryPick",
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "continue cherry-pick" },
					})
					.expect(HtmlLocator.role("button", { name: "Skip commit" }))
					.toBeDisabled();
			}),
	);
});
