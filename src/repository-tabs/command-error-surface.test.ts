import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { CommandError } from "../ipc/bindings";
import {
	describeCommandError,
	renderCommandErrorNotice,
} from "./command-error-surface";

const TestHarnessMessage = UiSchema.TaggedEnum({
	Dismissed: {},
});

const CommandErrorSchema = Schema.declare<CommandError>(
	(value): value is CommandError =>
		typeof value === "object" &&
		value !== null &&
		"message" in value &&
		"output" in value &&
		"failureClass" in value,
);

const ErrorSurfaceHarness = Html.component({
	name: "ErrorSurfaceHarness",
	props: Schema.Struct({
		action: Schema.String,
		error: CommandErrorSchema,
	}),
	model: Schema.Struct({ dismissed: Schema.Boolean }),
	message: TestHarnessMessage,
}).make({
	init: () => ({ dismissed: false }),
	update: {
		Dismissed: () => ({ dismissed: true }),
	},
	view: (h, model) =>
		model.dismissed
			? h.p("Dismissed")
			: renderCommandErrorNotice(h, {
					action: h.props.action,
					error: h.props.error,
					onDismiss: TestHarnessMessage.Dismissed(),
				}),
});

describe("describeCommandError", () => {
	it("preserves distinct git output and equivalent command for standard failures", () => {
		const error: CommandError = {
			message:
				"Could not open `/tmp/plain`: fatal: not a git repository (or any of the parent directories): .git",
			output:
				"fatal: not a git repository (or any of the parent directories): .git",
			command: "git rev-parse --show-toplevel",
			exitCode: 128,
			failureClass: { kind: "Other" },
		};

		expect(describeCommandError("Open repository", error)).toEqual({
			action: "Open repository",
			summary: error.message,
			lockPath: null,
			output: error.output,
			command: "git rev-parse --show-toplevel",
		});
	});

	it("surfaces the lock file path without repeating identical output for IndexLocked", () => {
		const error: CommandError = {
			message:
				"Another git process is running (lock file: /tmp/repo/.git/index.lock).",
			output:
				"fatal: Unable to create '/tmp/repo/.git/index.lock': File exists.",
			command: "git add README.md",
			exitCode: 128,
			failureClass: {
				kind: "IndexLocked",
				lockPath: "/tmp/repo/.git/index.lock",
			},
		};

		expect(describeCommandError("Stage file", error)).toEqual({
			action: "Stage file",
			summary:
				"Another git process is running. Canopy leaves the lock file untouched.",
			lockPath: "/tmp/repo/.git/index.lock",
			output: error.output,
			command: "git add README.md",
		});
	});
});

describe("renderCommandErrorNotice", () => {
	it.effect(
		"renders git output in action context with no retry button and dismisses cleanly",
		() =>
			Effect.gen(function* () {
				const error: CommandError = {
					message: "Commit hook failed",
					output: "husky - pre-commit script failed (code 1)",
					command: "git commit -m 'test'",
					exitCode: 1,
					failureClass: { kind: "Other" },
				};
				const scene = yield* HtmlScene.make(ErrorSurfaceHarness, {
					action: "Commit",
					error,
				});

				scene
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Commit failed/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/husky - pre-commit script failed \(code 1\)/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/git commit -m 'test'/u)
					.expect(HtmlLocator.role("button", { name: "Retry" }))
					.toBeAbsent()
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expectNone()
					.expect(Locator.text("Dismissed"))
					.toExist();
			}),
	);
});
