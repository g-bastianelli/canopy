import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import { StashDetailPanel, StashDetailPanelEvents } from "./stash-detail-panel";

describe("StashDetailPanel", () => {
	const stash = {
		hash: "3333333333333333333333333333333333333333",
		baseCommit: "1111111111111111111111111111111111111111",
		message: "On main: saved work",
		timestamp: 1_733_600_100,
		selector: "refs/stash@{0}",
	};

	it.effect(
		"renders stash metadata and emits apply, pop, drop, base commit, and close events",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(StashDetailPanel, {
					repositoryId: "repo-1",
					stash,
					hasBaseCommit: true,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(Locator.text("On main: saved work"))
					.toExist()
					.expect(Locator.text("3333333"))
					.toExist()
					.click(HtmlLocator.role("button", { name: "Apply" }))
					.emitted(
						StashDetailPanelEvents.RequestedApply({
							stashHash: stash.hash,
							stashSelector: stash.selector,
							stashMessage: stash.message,
						}),
					)
					.click(HtmlLocator.role("button", { name: "Pop" }))
					.emitted(
						StashDetailPanelEvents.RequestedPop({
							stashHash: stash.hash,
							stashSelector: stash.selector,
							stashMessage: stash.message,
						}),
					)
					.click(HtmlLocator.role("button", { name: "Drop\u2026" }))
					.emitted(
						StashDetailPanelEvents.RequestedDrop({
							stashHash: stash.hash,
							stashSelector: stash.selector,
							stashMessage: stash.message,
						}),
					)
					.click(HtmlLocator.role("button", { name: "1111111" }))
					.emitted(
						StashDetailPanelEvents.SelectedBaseCommit({
							hash: stash.baseCommit,
						}),
					)
					.click(HtmlLocator.role("button", { name: "Close stash detail" }))
					.emitted(StashDetailPanelEvents.RequestedClose());
			}),
	);

	it.effect(
		"disables Apply, Pop, and Drop while an operation is running in the tab (AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(StashDetailPanel, {
					repositoryId: "repo-1",
					stash,
					hasBaseCommit: false,
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "stash changes" },
					})
					.expect(HtmlLocator.role("button", { name: "Apply" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: "Pop" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: "Drop\u2026" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: "1111111" }))
					.toBeAbsent();
			}),
	);
});
