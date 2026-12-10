import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import type { CommandError } from "../ipc/bindings";
import {
	CreateBranchDialogEvents,
	CreateBranchDialogMessage,
	CreateBranchDialogNoDeps,
	ValidateNewBranchName,
} from "./create-branch-dialog";

const defaultProps = {
	repositoryId: "repo-1",
	commitHash: "1111111111111111111111111111111111111111",
	commitSubject: "Initial commit",
	initialName: "",
	initialError: null,
} as const;

describe("CreateBranchDialog", () => {
	it.effect(
		"rejects empty and invalid or duplicate names inline without creating, and emits Confirmed for valid names (AC-034, AC-035)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(
					CreateBranchDialogNoDeps,
					defaultProps,
				);

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(HtmlLocator.role("dialog", { name: "Create branch" }))
					.toExist()
					// Empty submit shows inline validation error with zero IPC calls.
					.click(HtmlLocator.role("button", { name: "Create and switch" }))
					.expectNone()
					.expect(Locator.className("branch-dialog-error"))
					.toHaveText("Branch name cannot be empty.")
					// Typing an invalid name clears previous error and runs validation on submit.
					.type(HtmlLocator.label("Branch name"), "bad name")
					.click(HtmlLocator.role("button", { name: "Create and switch" }))
					.expectExact(
						ValidateNewBranchName.make({
							repositoryId: "repo-1",
							branchName: "bad name",
							generation: 1,
						}),
					)
					.resolve(
						ValidateNewBranchName,
						CreateBranchDialogMessage.SucceededValidate({
							result: {
								kind: "invalidName",
								branch: "bad name",
								reason: "'bad name' is not a valid branch name.",
							},
							generation: 1,
						}),
					)
					.expect(Locator.className("branch-dialog-error"))
					.toHaveText("'bad name' is not a valid branch name.")
					// Duplicate branch name stays open with reason.
					.type(HtmlLocator.label("Branch name"), "main")
					.click(HtmlLocator.role("button", { name: "Create and switch" }))
					.expectExact(
						ValidateNewBranchName.make({
							repositoryId: "repo-1",
							branchName: "main",
							generation: 2,
						}),
					)
					.resolve(
						ValidateNewBranchName,
						CreateBranchDialogMessage.SucceededValidate({
							result: {
								kind: "alreadyExists",
								branch: "main",
								reason: "A local branch named 'main' already exists.",
							},
							generation: 2,
						}),
					)
					.expect(Locator.className("branch-dialog-error"))
					.toHaveText("A local branch named 'main' already exists.")
					// Valid name emits Confirmed.
					.type(HtmlLocator.label("Branch name"), "feat/ok")
					.click(HtmlLocator.role("button", { name: "Create and switch" }))
					.expectExact(
						ValidateNewBranchName.make({
							repositoryId: "repo-1",
							branchName: "feat/ok",
							generation: 3,
						}),
					)
					.resolve(
						ValidateNewBranchName,
						CreateBranchDialogMessage.SucceededValidate({
							result: { kind: "valid", branch: "feat/ok" },
							generation: 3,
						}),
					)
					.emitted(
						CreateBranchDialogEvents.Confirmed({
							branchName: "feat/ok",
							commitHash: defaultProps.commitHash,
						}),
					);
			}),
	);

	it.effect(
		"disables submission when an operation is running and surfaces validation IPC failures (AC-071, AC-093)",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(CreateBranchDialogNoDeps, {
					...defaultProps,
					initialName: "feat/test",
				});

				const err: CommandError = {
					message: "git check-ref-format failed",
					output: "fatal: repository broken",
					command: "git check-ref-format --branch feat/test",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};

				story
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "push" },
					})
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					// Blocked while busy.
					.send(CreateBranchDialogMessage.Submitted())
					.expectNone()
					// Unblocked when idle; IPC failure shows error notice without retry.
					.shared(OperationStateKey, { runningByRepository: {} })
					.send(CreateBranchDialogMessage.Submitted())
					.expectExact(
						ValidateNewBranchName.make({
							repositoryId: "repo-1",
							branchName: "feat/test",
							generation: 1,
						}),
					)
					.resolve(
						ValidateNewBranchName,
						CreateBranchDialogMessage.FailedValidate({
							error: err,
							generation: 1,
						}),
					)
					.expectNone();

				expect(story.model.commandError).toEqual(err);

				// Cancel emits Closed.
				story
					.send(CreateBranchDialogMessage.ClickedCancel())
					.emitted(CreateBranchDialogEvents.Closed());
			}),
	);

	it.effect("closes on dialog cancel event", () =>
		Effect.gen(function* () {
			const scene = yield* HtmlScene.make(
				CreateBranchDialogNoDeps,
				defaultProps,
			);

			scene
				.shared(OperationStateKey, { runningByRepository: {} })
				.expectExact(HtmlCommand.Focus)
				.resolve(HtmlCommand.Focus, { found: true })
				.click(HtmlLocator.role("button", { name: "Cancel" }))
				.emitted(CreateBranchDialogEvents.Closed());
		}),
	);
});
