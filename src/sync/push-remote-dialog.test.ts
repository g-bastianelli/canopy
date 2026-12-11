import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { OperationStateKey } from "../components";
import { PushRemoteDialog, PushRemoteDialogEvents } from "./push-remote-dialog";

describe("PushRemoteDialog (AC-074, AC-071)", () => {
	it.effect(
		"preselects origin when present and emits the chosen remote on confirm",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(PushRemoteDialog, {
					repositoryId: "repo-1",
					branch: "feat/multi",
					branchIdentity: "666561742f6d756c7469",
					remotes: [
						{ name: "fork", identity: "666f726b" },
						{ name: "origin", identity: "6f726967696e" },
					],
					defaultRemoteIdentity: "6f726967696e",
					pending: false,
				});

				const originRadio = HtmlLocator.role("radio", { name: /origin/u });
				const forkRadio = HtmlLocator.role("radio", { name: /fork/u });
				const confirmBtn = HtmlLocator.role("button", {
					name: "Push and set upstream",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(
						HtmlLocator.role("heading", {
							name: "Choose a remote for feat/multi",
						}),
					)
					.toExist()
					.expect(originRadio)
					.toBeChecked(true)
					.expect(forkRadio)
					.toBeChecked(false)
					.click(confirmBtn)
					.emitted(
						PushRemoteDialogEvents.ConfirmedRemote({
							remoteIdentity: "6f726967696e",
							branchIdentity: "666561742f6d756c7469",
						}),
					)
					.click(forkRadio)
					.expectNone()
					.expect(forkRadio)
					.toBeChecked(true)
					.click(confirmBtn)
					.emitted(
						PushRemoteDialogEvents.ConfirmedRemote({
							remoteIdentity: "666f726b",
							branchIdentity: "666561742f6d756c7469",
						}),
					);
			}),
	);

	it.effect(
		"gates remote confirmation while an operation runs and closes on Cancel",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(PushRemoteDialog, {
					repositoryId: "repo-1",
					branch: "feat/multi",
					branchIdentity: "666561742f6d756c7469",
					remotes: [
						{ name: "origin", identity: "6f726967696e" },
						{ name: "upstream", identity: "757073747265616d" },
					],
					defaultRemoteIdentity: "6f726967696e",
					pending: false,
				});

				const confirmBtn = HtmlLocator.role("button", {
					name: "Push and set upstream",
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(confirmBtn)
					.toBeDisabled(true)
					.expect(confirmBtn)
					.toHaveAttribute("title", "Unavailable while commit is running")
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(confirmBtn)
					.toBeDisabled(false)
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(PushRemoteDialogEvents.Closed());
			}),
	);
});
