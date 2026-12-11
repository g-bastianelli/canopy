import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { CommandError } from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import {
	describeCommandError,
	renderCommandErrorNotice,
} from "./command-error-surface";

const TestHarnessMessage = UiSchema.TaggedEnum({
	Dismissed: {},
	Retried: {},
});

const ErrorSurfaceHarness = Html.component({
	name: "ErrorSurfaceHarness",
	props: Schema.Struct({
		action: Schema.String,
		error: CommandErrorSchema,
		note: Schema.NullOr(Schema.String),
		showRetry: Schema.Boolean,
	}),
	model: Schema.Struct({ dismissed: Schema.Boolean, retries: Schema.Finite }),
	message: TestHarnessMessage,
}).make({
	init: () => ({ dismissed: false, retries: 0 }),
	update: {
		Dismissed: ($) => $.evolve({ dismissed: true }),
		Retried: ($) => $.evolve({ retries: (n) => n + 1 }),
	},
	view: (h, model) =>
		model.dismissed
			? h.p("Dismissed")
			: h.div(
					renderCommandErrorNotice(h, {
						action: h.props.action,
						error: h.props.error,
						...(h.props.note !== null ? { note: h.props.note } : {}),
						onDismiss: TestHarnessMessage.Dismissed(),
						...(h.props.showRetry
							? {
									retry: {
										label: "Retry",
										onRetry: TestHarnessMessage.Retried(),
									},
								}
							: {}),
					}),
					h.p.attr("data-retries", String(model.retries)).children(""),
				),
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

	it("describes CheckoutBlockedByLocalChanges with git's output and command", () => {
		const error: CommandError = {
			message:
				"error: Your local changes to the following files would be overwritten by checkout:\n\tfile.txt",
			output:
				"error: Your local changes to the following files would be overwritten by checkout:\n\tfile.txt",
			command: "git switch --no-guess topic",
			exitCode: 1,
			failureClass: { kind: "CheckoutBlockedByLocalChanges" },
		};

		expect(describeCommandError("Checkout topic", error)).toEqual({
			action: "Checkout topic",
			summary: error.message,
			lockPath: null,
			output: null,
			command: "git switch --no-guess topic",
		});
	});

	it("describes DivergentPullWithoutStrategy with branch/upstream summary and command", () => {
		const error: CommandError = {
			message:
				"Branch `main` and upstream `origin/main` have diverged (1 local, 2 upstream) and no pull strategy is configured.",
			output: "",
			command: "git pull",
			exitCode: null,
			failureClass: {
				kind: "DivergentPullWithoutStrategy",
				branch: "main",
				branchIdentity: "6d61696e",
				upstream: "origin/main",
				upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
				ahead: 1,
				behind: 2,
			},
		};

		expect(describeCommandError("Pull", error)).toEqual({
			action: "Pull",
			summary: error.message,
			lockPath: null,
			output: null,
			command: "git pull",
		});
	});

	it("describes PushRejected with branch/remote summary, git output, and command", () => {
		const error: CommandError = {
			message:
				"Push of `main` to `origin` (`origin/main`) was rejected (1 local, 2 remote).",
			output:
				"!\trefs/heads/main:refs/heads/main\t[rejected] (non-fast-forward)",
			command: "git push -- origin refs/heads/main:refs/heads/main",
			exitCode: 1,
			failureClass: {
				kind: "PushRejected",
				branch: "main",
				branchIdentity: "6d61696e",
				expectedLocalOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				remote: "origin",
				remoteIdentity: "6f726967696e",
				expectedPushEndpointIdentity: "2f746d702f6f726967696e2e676974",
				upstream: "origin/main",
				upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
				dstRefIdentity: "726566732f68656164732f6d61696e",
				expectedRemoteOid: "1111111111111111111111111111111111111111",
				ahead: 1,
				behind: 2,
				canPull: true,
				canForceWithLease: true,
				setUpstream: false,
			},
		};

		expect(describeCommandError("Push", error)).toEqual({
			action: "Push",
			summary: error.message,
			lockPath: null,
			output: error.output,
			command: "git push -- origin refs/heads/main:refs/heads/main",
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
					note: null,
					showRetry: false,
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

	it.effect("renders an explicit Retry action when requested", () =>
		Effect.gen(function* () {
			const error: CommandError = {
				message: "git log failed",
				output: "fatal: bad object",
				command: "git log --topo-order",
				exitCode: 128,
				failureClass: { kind: "Other" },
			};
			const scene = yield* HtmlScene.make(ErrorSurfaceHarness, {
				action: "Load graph",
				error,
				note: null,
				showRetry: true,
			});

			scene
				.expect(HtmlLocator.role("button", { name: "Retry" }))
				.toExist()
				.click(HtmlLocator.role("button", { name: "Retry" }))
				.expectNone()
				.expect(Locator.attr("data-retries", "1"))
				.toExist();
		}),
	);

	it.effect("renders an explicit note alongside git output when provided", () =>
		Effect.gen(function* () {
			const error: CommandError = {
				message: "fatal: 'wt-branch' is already used by worktree",
				output: "fatal: 'wt-branch' is already used by worktree",
				command: "git switch --no-guess wt-branch",
				exitCode: 128,
				failureClass: { kind: "Other" },
			};
			const scene = yield* HtmlScene.make(ErrorSurfaceHarness, {
				action: "Stash and switch to wt-branch",
				error,
				note: 'Your changes are saved in the new stash "Before switching to wt-branch", which stays in the graph.',
				showRetry: false,
			});

			scene
				.expect(HtmlLocator.role("alert"))
				.toHaveText(
					/Changes are saved in the new stash|saved in the new stash/u,
				)
				.expect(HtmlLocator.role("alert"))
				.toHaveText(/already used by worktree/u);
		}),
	);
});
