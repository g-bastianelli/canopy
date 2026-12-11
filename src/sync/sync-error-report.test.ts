import { describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { CommandError } from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import {
	renderAutoFetchFailureNotice,
	renderSyncFailureReport,
} from "./sync-error-report";

const TestMessage = UiSchema.TaggedEnum({
	Retried: {},
	Dismissed: {},
});

const SyncReportHarness = Html.component({
	name: "SyncReportHarness",
	props: Schema.Struct({
		action: Schema.String,
		error: CommandErrorSchema,
		retryDisabled: Schema.Boolean,
	}),
	model: Schema.Struct({
		dismissed: Schema.Boolean,
		retries: Schema.Finite,
	}),
	message: TestMessage,
}).make({
	init: () => ({ dismissed: false, retries: 0 }),
	update: {
		Retried: ($) => $.evolve({ retries: (n) => n + 1 }),
		Dismissed: ($) => $.evolve({ dismissed: true }),
	},
	view: (h, model) =>
		model.dismissed
			? h.p("Dismissed")
			: h.div(
					renderSyncFailureReport(h, {
						action: h.props.action,
						error: h.props.error,
						onDismiss: TestMessage.Dismissed(),
						retry: {
							label: "Retry",
							onRetry: TestMessage.Retried(),
							disabled: h.props.retryDisabled,
						},
					}),
					h.p.attr("data-retries", String(model.retries)).children(""),
				),
});

const AutoFetchNoticeHarness = Html.component({
	name: "AutoFetchNoticeHarness",
	props: Schema.Struct({
		repositoryName: Schema.String,
		error: CommandErrorSchema,
	}),
	model: Schema.Struct({ dismissed: Schema.Boolean }),
	message: TestMessage,
}).make({
	init: () => ({ dismissed: false }),
	update: {
		Retried: ($) => $.model,
		Dismissed: ($) => $.evolve({ dismissed: true }),
	},
	view: (h, model) =>
		model.dismissed
			? h.p("Notice dismissed")
			: renderAutoFetchFailureNotice(h, {
					repositoryName: h.props.repositoryName,
					error: h.props.error,
					onDismiss: TestMessage.Dismissed(),
				}),
});

describe("sync error reports (AC-040, AC-046)", () => {
	it.effect(
		"renders git's message with the equivalent terminal command and handles retry/dismiss",
		() =>
			Effect.gen(function* () {
				const error: CommandError = {
					message:
						"fatal: Could not read from remote repository.\nPlease make sure you have the correct access rights.",
					output:
						"fatal: Could not read from remote repository.\nPlease make sure you have the correct access rights.",
					command: "git fetch --all --prune",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const scene = yield* HtmlScene.make(SyncReportHarness, {
					action: "Fetch",
					error,
					retryDisabled: false,
				});

				scene
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Fetch failed/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Could not read from remote repository/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Run in terminal: git fetch --all --prune/u)
					.click(HtmlLocator.role("button", { name: "Retry" }))
					.expectNone()
					.expect(Locator.attr("data-retries", "1"))
					.toExist()
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expectNone()
					.expect(Locator.text("Dismissed"))
					.toExist();
			}),
	);

	it.effect(
		"disables Retry while another mutating operation holds the tab lock",
		() =>
			Effect.gen(function* () {
				const error: CommandError = {
					message: "fatal: unable to access remote",
					output: "fatal: unable to access remote",
					command: "git fetch --all --prune",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const scene = yield* HtmlScene.make(SyncReportHarness, {
					action: "Fetch",
					error,
					retryDisabled: true,
				});

				scene
					.expect(HtmlLocator.role("button", { name: "Retry" }))
					.toBeDisabled();
			}),
	);

	it.effect(
		"renders a non-blocking status notice (never a dialog) for auto-fetch failure",
		() =>
			Effect.gen(function* () {
				const error: CommandError = {
					message: "ssh: Could not resolve hostname github.com",
					output: "ssh: Could not resolve hostname github.com",
					command: "git fetch --all --prune",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const scene = yield* HtmlScene.make(AutoFetchNoticeHarness, {
					repositoryName: "canopy",
					error,
				});

				scene
					.expect(HtmlLocator.role("dialog"))
					.toBeAbsent()
					.expect(HtmlLocator.role("status"))
					.toHaveText(/Automatic fetch failed for canopy/u)
					.expect(HtmlLocator.role("status"))
					.toHaveText(/Could not resolve hostname github\.com/u)
					.expect(HtmlLocator.role("status"))
					.toHaveText(/next 5-minute interval/u)
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expectNone()
					.expect(Locator.text("Notice dismissed"))
					.toExist();
			}),
	);
});
