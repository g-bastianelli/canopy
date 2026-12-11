import { describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { AutoFetchState } from "../ipc/bindings";
import { AutoFetchStateSchema } from "./sync-ipc-schemas";
import { renderAutoFetchTabIndicator, renderSyncToolbar } from "./sync-toolbar";

const ToolbarMessage = UiSchema.TaggedEnum({
	ClickedFetch: {},
	ToggledWarning: {},
});

const ToolbarHarness = Html.component({
	name: "ToolbarHarness",
	props: Schema.Struct({
		busy: Schema.Boolean,
		operation: Schema.NullOr(Schema.String),
		autoFetch: AutoFetchStateSchema,
	}),
	model: Schema.Struct({
		fetches: Schema.Finite,
		expanded: Schema.Boolean,
	}),
	message: ToolbarMessage,
}).make({
	init: () => ({ fetches: 0, expanded: false }),
	update: {
		ClickedFetch: ($) => $.evolve({ fetches: (n) => n + 1 }),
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
				onFetch: ToolbarMessage.ClickedFetch(),
			}),
			h.p.attr("data-fetches", String(model.fetches)).children(""),
		),
});

describe("sync toolbar and tab indicator", () => {
	it.effect(
		"keeps Fetch enabled during background auto-fetch and disables it during user mutations (AC-071, AC-080)",
		() =>
			Effect.gen(function* () {
				const runningAutoFetch: AutoFetchState = { state: "running" };
				const autoFetchScene = yield* HtmlScene.make(ToolbarHarness, {
					busy: false,
					operation: null,
					autoFetch: runningAutoFetch,
				});

				const fetchBtn = HtmlLocator.role("button", { name: "Fetch" });
				autoFetchScene
					.expect(fetchBtn)
					.toBeDisabled(false)
					.click(fetchBtn)
					.expectNone()
					.expect(Locator.attr("data-fetches", "1"))
					.toExist();

				const busyScene = yield* HtmlScene.make(ToolbarHarness, {
					busy: true,
					operation: "commit",
					autoFetch: { state: "idle" },
				});
				busyScene
					.expect(fetchBtn)
					.toBeDisabled()
					.expect(fetchBtn)
					.toHaveAttribute("title", "Unavailable while commit is running");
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
