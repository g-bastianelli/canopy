import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import type { CommandError } from "../ipc/bindings";
import {
	CheckoutBlockedDialog,
	CheckoutBlockedDialogEvents,
} from "./checkout-blocked-dialog";

describe("CheckoutBlockedDialog", () => {
	const blockedError: CommandError = {
		message: "error: Your local changes to file.txt would be overwritten",
		output:
			"error: Your local changes to the following files would be overwritten by checkout:\n\tfile.txt",
		command: "git switch --no-guess feat/topic",
		exitCode: 1,
		failureClass: { kind: "CheckoutBlockedByLocalChanges" },
	};

	it.effect(
		"shows git's reason, explains untracked-inclusive stashing, and emits ConfirmedStashAndSwitch on user click (AC-033)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CheckoutBlockedDialog, {
					repositoryId: "repo-1",
					target: { kind: "local", branch: "feat/topic" },
					error: blockedError,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(
						HtmlLocator.role("heading", {
							name: "Cannot switch to feat/topic",
						}),
					)
					.toExist()
					.expect(Locator.className("command-error-output"))
					.toHaveText(/file\.txt/u)
					.expect(Locator.className("command-error-meta"))
					.toHaveText(/git switch --no-guess feat\/topic/u)
					.expect(Locator.className("branch-dialog-copy-muted"))
					.toHaveText(/untracked files included/u)
					.click(HtmlLocator.role("button", { name: "Stash and switch" }))
					.emitted(
						CheckoutBlockedDialogEvents.ConfirmedStashAndSwitch({
							target: { kind: "local", branch: "feat/topic" },
						}),
					);
			}),
	);

	it.effect(
		"describes tracking branch creation for remote targets and disables action while busy (AC-032, AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CheckoutBlockedDialog, {
					repositoryId: "repo-1",
					target: {
						kind: "remote",
						remote: "origin",
						branch: "feat/remote-topic",
					},
					error: blockedError,
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "fetch" },
					})
					.expect(
						HtmlLocator.role("heading", {
							name: "Cannot switch to origin/feat/remote-topic",
						}),
					)
					.toExist()
					.expect(Locator.className("branch-dialog-copy-muted"))
					.toHaveText(
						/creates local branch feat\/remote-topic tracking origin\/feat\/remote-topic/u,
					)
					.expect(HtmlLocator.role("button", { name: "Stash and switch" }))
					.toBeDisabled(true)
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("button", { name: "Stash and switch" }))
					.toBeDisabled(false)
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(CheckoutBlockedDialogEvents.Closed());
			}),
	);
});
