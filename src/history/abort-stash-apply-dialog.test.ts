import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import {
	AbortStashApplyDialog,
	AbortStashApplyDialogEvents,
} from "./abort-stash-apply-dialog";

describe("AbortStashApplyDialog", () => {
	it.effect(
		"warns that conflict resolutions in progress will be lost and emits Confirmed or Closed (AC-082)",
		() =>
			Effect.gen(function* () {
				const hash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
				const scene = yield* HtmlScene.make(AbortStashApplyDialog, {
					repositoryId: "repo-1",
					stashHash: hash,
					stashMessage: "On main: my wip",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("dialog", { name: "Abort stash apply?" }))
					.toExist()
					.expect(Locator.text("Conflict resolutions in progress will be lost"))
					.toExist()
					.expect(
						Locator.text(
							"Every file the stash “On main: my wip” touched returns to the current commit. Other files are left unchanged and the stash is kept.",
						),
					)
					.toExist()
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(AbortStashApplyDialogEvents.Closed())
					.click(HtmlLocator.role("button", { name: "Abort stash apply" }))
					.emitted(AbortStashApplyDialogEvents.Confirmed({ stashHash: hash }));
			}),
	);

	it.effect(
		"disables confirmation while another operation runs in the tab (AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(AbortStashApplyDialog, {
					repositoryId: "repo-1",
					stashHash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					stashMessage: "On main: work",
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(HtmlLocator.role("button", { name: "Abort stash apply" }))
					.toBeDisabled();
			}),
	);
});
