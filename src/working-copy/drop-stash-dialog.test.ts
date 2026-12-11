import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import { DropStashDialog, DropStashDialogEvents } from "./drop-stash-dialog";

describe("DropStashDialog", () => {
	const stashHash = "3333333333333333333333333333333333333333";
	const stashSelector = "refs/stash@{0}";
	const stashMessage = "WIP on main: auth refactor";

	it.effect(
		"names the stash and emits Confirmed only after confirmation (AC-030)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(DropStashDialog, {
					repositoryId: "repo-1",
					stashHash,
					stashSelector,
					stashMessage,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("dialog", { name: "Drop stash?" }))
					.toExist()
					.expect(Locator.text(stashMessage))
					.toExist()
					.expect(Locator.text("3333333"))
					.toExist()
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(DropStashDialogEvents.Closed())
					.click(HtmlLocator.role("button", { name: "Drop stash" }))
					.emitted(
						DropStashDialogEvents.Confirmed({
							stashHash,
							stashSelector,
							stashMessage,
						}),
					);
			}),
	);

	it.effect(
		"disables Drop stash while an operation is running in the tab (AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(DropStashDialog, {
					repositoryId: "repo-1",
					stashHash,
					stashSelector,
					stashMessage,
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "pop stash" },
					})
					.expect(HtmlLocator.role("button", { name: "Drop stash" }))
					.toBeDisabled();
			}),
	);
});
