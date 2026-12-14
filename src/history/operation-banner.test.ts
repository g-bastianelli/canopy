import { describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey, readOperationGate } from "../components";
import {
	renderRepositoryOperationBanner,
	renderStashApplyBanner,
} from "./operation-banner";
import { ActiveRepositoryOperationSchema } from "./operations-ipc-schemas";

const BannerHostMessage = UiSchema.TaggedEnum({
	ClickedResolve: {},
	ClickedContinue: {},
	ClickedSkip: {},
	ClickedAbort: {},
});

const BannerHostEvents = UiSchema.TaggedEnum({
	ResolveClicked: {},
	ContinueClicked: {},
	SkipClicked: {},
	AbortClicked: {},
});

const BannerHost = Html.component({
	name: "BannerHost",
	props: Schema.Struct({
		repositoryId: Schema.String,
		operation: ActiveRepositoryOperationSchema,
		conflictedCount: Schema.Finite,
		canSkipOperation: Schema.Boolean,
		showResolveConflicts: Schema.Boolean,
		pendingAction: Schema.NullOr(
			Schema.Literals(["continue", "skip", "abort"]),
		),
	}),
	model: Schema.Struct({}),
	message: BannerHostMessage,
	events: BannerHostEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: () => ({}),
	update: {
		ClickedResolve: ($) => $.emit(BannerHostEvents.ResolveClicked()),
		ClickedContinue: ($) => $.emit(BannerHostEvents.ContinueClicked()),
		ClickedSkip: ($) => $.emit(BannerHostEvents.SkipClicked()),
		ClickedAbort: ($) => $.emit(BannerHostEvents.AbortClicked()),
	},
	view: (h) =>
		renderRepositoryOperationBanner(h, {
			operation: h.props.operation,
			conflictedCount: h.props.conflictedCount,
			canSkipOperation: h.props.canSkipOperation,
			gate: readOperationGate(h.reads.operations, h.props.repositoryId),
			pendingAction: h.props.pendingAction,
			showResolveConflicts: h.props.showResolveConflicts,
			onResolveConflicts: BannerHostMessage.ClickedResolve(),
			onContinue: BannerHostMessage.ClickedContinue(),
			onSkip: BannerHostMessage.ClickedSkip(),
			onAbort: BannerHostMessage.ClickedAbort(),
		}),
});

const StashApplyBannerHost = Html.component({
	name: "StashApplyBannerHost",
	props: Schema.Struct({
		repositoryId: Schema.String,
		stashMessage: Schema.String,
		conflictedCount: Schema.Finite,
		aborting: Schema.Boolean,
		showResolveConflicts: Schema.Boolean,
	}),
	model: Schema.Struct({}),
	message: BannerHostMessage,
	events: BannerHostEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: () => ({}),
	update: {
		ClickedResolve: ($) => $.emit(BannerHostEvents.ResolveClicked()),
		ClickedContinue: ($) => $.emit(BannerHostEvents.ContinueClicked()),
		ClickedSkip: ($) => $.emit(BannerHostEvents.SkipClicked()),
		ClickedAbort: ($) => $.emit(BannerHostEvents.AbortClicked()),
	},
	view: (h) =>
		renderStashApplyBanner(h, {
			stashMessage: h.props.stashMessage,
			conflictedCount: h.props.conflictedCount,
			gate: readOperationGate(h.reads.operations, h.props.repositoryId),
			aborting: h.props.aborting,
			showResolveConflicts: h.props.showResolveConflicts,
			onResolveConflicts: BannerHostMessage.ClickedResolve(),
			onAbort: BannerHostMessage.ClickedAbort(),
		}),
});

describe("OperationBanner", () => {
	it.effect(
		"disables Continue while conflicts remain and enables it at 0 conflicts (AC-062)",
		() =>
			Effect.gen(function* () {
				const conflictedScene = yield* HtmlScene.make(BannerHost, {
					repositoryId: "repo-1",
					operation: "merge",
					conflictedCount: 2,
					canSkipOperation: false,
					showResolveConflicts: true,
					pendingAction: null,
				});

				conflictedScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("region", { name: "Merge in progress" }))
					.toExist()
					.expect(Locator.text("2 conflicted files remaining"))
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Continue" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: "Resolve conflicts" }))
					.toBeDisabled(false)
					.expect(HtmlLocator.role("button", { name: "Abort" }))
					.toBeDisabled(false)
					.expect(HtmlLocator.role("button", { name: "Skip" }))
					.toBeAbsent();

				const resolvedScene = yield* HtmlScene.make(BannerHost, {
					repositoryId: "repo-1",
					operation: "merge",
					conflictedCount: 0,
					canSkipOperation: false,
					showResolveConflicts: true,
					pendingAction: null,
				});

				resolvedScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(Locator.text("All conflicts resolved"))
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Continue" }))
					.toBeDisabled(false)
					.click(HtmlLocator.role("button", { name: "Continue" }))
					.emitted(BannerHostEvents.ContinueClicked())
					.click(HtmlLocator.role("button", { name: "Abort" }))
					.emitted(BannerHostEvents.AbortClicked());
			}),
	);

	it.effect(
		"offers Skip only when rebase or cherry-pick resolution leaves nothing to commit (AC-092)",
		() =>
			Effect.gen(function* () {
				const rebaseScene = yield* HtmlScene.make(BannerHost, {
					repositoryId: "repo-1",
					operation: "rebase",
					conflictedCount: 0,
					canSkipOperation: true,
					showResolveConflicts: false,
					pendingAction: null,
				});

				rebaseScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("region", { name: "Rebase in progress" }))
					.toExist()
					.expect(
						Locator.text(
							"All conflicts resolved — resolution leaves nothing to commit",
						),
					)
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Skip" }))
					.toBeDisabled(false)
					.click(HtmlLocator.role("button", { name: "Skip" }))
					.emitted(BannerHostEvents.SkipClicked());

				// Merge never shows Skip even if flag were passed defensively.
				const mergeScene = yield* HtmlScene.make(BannerHost, {
					repositoryId: "repo-1",
					operation: "merge",
					conflictedCount: 0,
					canSkipOperation: true,
					showResolveConflicts: false,
					pendingAction: null,
				});
				mergeScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("button", { name: "Skip" }))
					.toBeAbsent();
			}),
	);

	it.effect(
		"disables Continue, Skip, and Abort while an operation is running in the tab (AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(BannerHost, {
					repositoryId: "repo-1",
					operation: "cherryPick",
					conflictedCount: 0,
					canSkipOperation: true,
					showResolveConflicts: false,
					pendingAction: null,
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "continue cherry-pick" },
					})
					.expect(
						HtmlLocator.role("region", { name: "Cherry-pick in progress" }),
					)
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Continue" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: "Skip" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: "Abort" }))
					.toBeDisabled();
			}),
	);

	it.effect(
		"renders stash-apply banner naming the stash with Abort only and respects operation gate (AC-029, AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(StashApplyBannerHost, {
					repositoryId: "repo-1",
					stashMessage: "On main: draft API",
					conflictedCount: 2,
					aborting: false,
					showResolveConflicts: true,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(
						HtmlLocator.role("region", {
							name: "Stash “On main: draft API” applied with conflicts",
						}),
					)
					.toExist()
					.expect(Locator.text("2 conflicted files remaining"))
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Continue" }))
					.toBeAbsent()
					.expect(HtmlLocator.role("button", { name: "Skip" }))
					.toBeAbsent()
					.expect(HtmlLocator.role("button", { name: "Resolve conflicts" }))
					.toBeDisabled(false)
					.click(HtmlLocator.role("button", { name: "Resolve conflicts" }))
					.emitted(BannerHostEvents.ResolveClicked())
					.expect(HtmlLocator.role("button", { name: "Abort" }))
					.toBeDisabled(false)
					.click(HtmlLocator.role("button", { name: "Abort" }))
					.emitted(BannerHostEvents.AbortClicked())
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(HtmlLocator.role("button", { name: "Abort" }))
					.toBeDisabled();
			}),
	);
});
