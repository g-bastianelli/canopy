import { describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { AutoFetchState } from "../ipc/bindings";
import {
	AutoFetchStateSchema,
	PullTargetSchema,
	PushTargetSchema,
} from "./sync-ipc-schemas";
import { renderAutoFetchTabIndicator, renderSyncToolbar } from "./sync-toolbar";

const ToolbarMessage = UiSchema.TaggedEnum({
	ClickedFetch: {},
	ClickedPull: {},
	ClickedPush: {},
	ToggledWarning: {},
});

const ToolbarHarness = Html.component({
	name: "ToolbarHarness",
	props: Schema.Struct({
		busy: Schema.Boolean,
		operation: Schema.NullOr(Schema.String),
		autoFetch: AutoFetchStateSchema,
		pullTarget: Schema.NullOr(PullTargetSchema),
		pushTarget: Schema.NullOr(PushTargetSchema),
	}),
	model: Schema.Struct({
		fetches: Schema.Finite,
		pulls: Schema.Finite,
		pushes: Schema.Finite,
		expanded: Schema.Boolean,
	}),
	message: ToolbarMessage,
}).make({
	init: () => ({ fetches: 0, pulls: 0, pushes: 0, expanded: false }),
	update: {
		ClickedFetch: ($) => $.evolve({ fetches: (n) => n + 1 }),
		ClickedPull: ($) => $.evolve({ pulls: (n) => n + 1 }),
		ClickedPush: ($) => $.evolve({ pushes: (n) => n + 1 }),
		ToggledWarning: ($) => $.evolve({ expanded: (b) => !b }),
	},
	view: (h, model) =>
		h.div(
			renderAutoFetchTabIndicator(h, {
				repositoryName: "canopy",
				autoFetch: h.props.autoFetch,
				expanded: model.expanded,
				onToggleError: ToolbarMessage.ToggledWarning(),
			}),
			renderSyncToolbar(h, {
				gate: { busy: h.props.busy, operation: h.props.operation },
				pullTarget: h.props.pullTarget,
				pushTarget: h.props.pushTarget,
				onFetch: ToolbarMessage.ClickedFetch(),
				onPull: ToolbarMessage.ClickedPull(),
				onPush: ToolbarMessage.ClickedPush(),
			}),
			h.p.attr("data-fetches", String(model.fetches)).children(""),
			h.p.attr("data-pulls", String(model.pulls)).children(""),
			h.p.attr("data-pushes", String(model.pushes)).children(""),
		),
});

describe("sync toolbar and tab indicator", () => {
	it.effect(
		"keeps Fetch and Pull enabled during background auto-fetch and disables both during user mutations (AC-041, AC-071, AC-080)",
		() =>
			Effect.gen(function* () {
				const runningAutoFetch: AutoFetchState = { state: "running" };
				const autoFetchScene = yield* HtmlScene.make(ToolbarHarness, {
					busy: false,
					operation: null,
					autoFetch: runningAutoFetch,
					pullTarget: {
						kind: "available",
						branch: "main",
						upstream: "origin/main",
					},
					pushTarget: {
						kind: "upstream",
						branch: "main",
						branchIdentity: "6d61696e",
						remote: "origin",
						upstream: "origin/main",
						upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
					},
				});

				const fetchBtn = HtmlLocator.role("button", { name: "Fetch" });
				const pullBtn = HtmlLocator.role("button", { name: "Pull" });
				const pushBtn = HtmlLocator.role("button", { name: "Push" });
				autoFetchScene
					.expect(fetchBtn)
					.toBeDisabled(false)
					.expect(pullBtn)
					.toBeDisabled(false)
					.expect(pushBtn)
					.toBeDisabled(false)
					.click(fetchBtn)
					.expectNone()
					.expect(Locator.attr("data-fetches", "1"))
					.toExist()
					.click(pullBtn)
					.expectNone()
					.expect(Locator.attr("data-pulls", "1"))
					.toExist()
					.click(pushBtn)
					.expectNone()
					.expect(Locator.attr("data-pushes", "1"))
					.toExist();

				const busyScene = yield* HtmlScene.make(ToolbarHarness, {
					busy: true,
					operation: "commit",
					autoFetch: { state: "idle" },
					pullTarget: {
						kind: "available",
						branch: "main",
						upstream: "origin/main",
					},
					pushTarget: {
						kind: "upstream",
						branch: "main",
						branchIdentity: "6d61696e",
						remote: "origin",
						upstream: "origin/main",
						upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
					},
				});
				busyScene
					.expect(fetchBtn)
					.toBeDisabled()
					.expect(pullBtn)
					.toBeDisabled()
					.expect(pushBtn)
					.toBeDisabled()
					.expect(fetchBtn)
					.toHaveAttribute("title", "Unavailable while commit is running")
					.expect(pullBtn)
					.toHaveAttribute("title", "Unavailable while commit is running")
					.expect(pushBtn)
					.toHaveAttribute("title", "Unavailable while commit is running");
			}),
	);

	it.effect(
		"disables Pull when the current branch has no upstream or HEAD is detached (AC-041)",
		() =>
			Effect.gen(function* () {
				const pullBtn = HtmlLocator.role("button", { name: "Pull" });
				const noUpstreamScene = yield* HtmlScene.make(ToolbarHarness, {
					busy: false,
					operation: null,
					autoFetch: { state: "idle" },
					pullTarget: { kind: "noUpstream", branch: "topic" },
					pushTarget: null,
				});
				noUpstreamScene
					.expect(pullBtn)
					.toBeDisabled(true)
					.expect(pullBtn)
					.toHaveAttribute("title", "Branch topic has no upstream configured");

				const detachedScene = yield* HtmlScene.make(ToolbarHarness, {
					busy: false,
					operation: null,
					autoFetch: { state: "idle" },
					pullTarget: { kind: "detached" },
					pushTarget: { kind: "detached" },
				});
				detachedScene
					.expect(pullBtn)
					.toBeDisabled(true)
					.expect(pullBtn)
					.toHaveAttribute("title", "Cannot pull while HEAD is detached")
					.expect(HtmlLocator.role("button", { name: "Push" }))
					.toBeDisabled(true)
					.expect(HtmlLocator.role("button", { name: "Push" }))
					.toHaveAttribute("title", "Cannot push while HEAD is detached");

				const unavailableScene = yield* HtmlScene.make(ToolbarHarness, {
					busy: false,
					operation: null,
					autoFetch: { state: "idle" },
					pullTarget: {
						kind: "unavailable",
						error: {
							message: "Could not read HEAD",
							output: "fatal: invalid HEAD",
							command: "git symbolic-ref --quiet HEAD",
							exitCode: 128,
							failureClass: { kind: "Other" },
						},
					},
					pushTarget: null,
				});
				unavailableScene
					.expect(pullBtn)
					.toBeDisabled(true)
					.expect(pullBtn)
					.toHaveAttribute("title", "Pull unavailable: Could not read HEAD");
			}),
	);

	it.effect(
		"disables Push and states no remote is configured when PushTarget is noRemote (AC-075)",
		() =>
			Effect.gen(function* () {
				const pushBtn = HtmlLocator.role("button", { name: "Push" });
				const scene = yield* HtmlScene.make(ToolbarHarness, {
					busy: false,
					operation: null,
					autoFetch: { state: "idle" },
					pullTarget: { kind: "noUpstream", branch: "main" },
					pushTarget: { kind: "noRemote" },
				});

				scene
					.expect(pushBtn)
					.toBeDisabled(true)
					.expect(pushBtn)
					.toHaveAttribute("title", "No remote is configured")
					.expect(Locator.attr("data-reason", "push-no-remote"))
					.toHaveText("No remote configured");

				const singleRemoteScene = yield* HtmlScene.make(ToolbarHarness, {
					busy: false,
					operation: null,
					autoFetch: { state: "idle" },
					pullTarget: { kind: "noUpstream", branch: "feat/a" },
					pushTarget: {
						kind: "singleRemote",
						branch: "feat/a",
						branchIdentity: "666561742f61",
						remote: "origin",
						remoteIdentity: "6f726967696e",
					},
				});
				singleRemoteScene
					.expect(pushBtn)
					.toBeDisabled(false)
					.expect(pushBtn)
					.toHaveAttribute("title", "Push feat/a to origin and set upstream")
					.expect(Locator.attr("data-reason", "push-no-remote"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"renders non-blocking warning indicator on auto-fetch failure and toggles details",
		() =>
			Effect.gen(function* () {
				const failedAutoFetch: AutoFetchState = {
					state: "failed",
					error: {
						message: "fatal: repository not found",
						output: "fatal: repository not found",
						command: "git fetch --all --prune",
						exitCode: 128,
						failureClass: { kind: "Other" },
					},
				};

				const scene = yield* HtmlScene.make(ToolbarHarness, {
					busy: false,
					operation: null,
					autoFetch: failedAutoFetch,
					pullTarget: null,
					pushTarget: null,
				});

				const warningBtn = Locator.attr("data-auto-fetch-error", "true");
				scene
					.expect(warningBtn)
					.toHaveAttribute("aria-expanded", "false")
					.expect(warningBtn)
					.toHaveAttribute("title", /fatal: repository not found/u)
					.click(warningBtn)
					.expectNone()
					.expect(warningBtn)
					.toHaveAttribute("aria-expanded", "true");
			}),
	);
});
