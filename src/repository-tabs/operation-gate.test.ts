import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Story } from "effect/ui/testing";
import { readCompletedOperationRevision } from "../components";
import {
	EMPTY_PULL_REQUEST_STATE,
	PullRequestStateKey,
} from "../pull-requests";
import { EMPTY_SYNC_STATE, SyncStateKey } from "../sync";
import { StashDetailPanel } from "../working-copy";
import {
	OperationStateKey,
	OperationStateMessage,
	OperationStateProvider,
	readOperationGate,
} from "./operation-gate";
import {
	LoadEnvironment,
	RepositoryShellNoDeps,
	RestoreTabs,
} from "./repository-shell";
import { RepositoryShellMessage } from "./repository-shell-model";
import { OperationLifecycleEvent } from "./tabs-ipc";

describe("OperationStateProvider Story", () => {
	it.effect(
		"tracks running operations per repository and clears on success or failure",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(OperationStateProvider, {});
				expect(story.subscriptions).toEqual(["operations"]);
				expect(readOperationGate(story.model, "repo-1")).toEqual({
					busy: false,
					operation: null,
				});
				expect(readCompletedOperationRevision(story.model, "repo-1")).toBe(0);

				story.expectNone().subscription(
					"operations",
					OperationStateMessage.ReceivedOperationEvent({
						event: OperationLifecycleEvent.Started({
							repositoryId: "repo-1",
							operation: "fetch",
							revision: 1,
						}),
					}),
				);

				expect(readOperationGate(story.model, "repo-1")).toEqual({
					busy: true,
					operation: "fetch",
				});
				expect(readOperationGate(story.model, "repo-2")).toEqual({
					busy: false,
					operation: null,
				});

				story.expectNone().subscription(
					"operations",
					OperationStateMessage.ReceivedOperationEvent({
						event: OperationLifecycleEvent.Started({
							repositoryId: "repo-2",
							operation: "commit",
							revision: 2,
						}),
					}),
				);
				expect(readOperationGate(story.model, "repo-2")).toEqual({
					busy: true,
					operation: "commit",
				});

				story.expectNone().subscription(
					"operations",
					OperationStateMessage.ReceivedOperationEvent({
						event: OperationLifecycleEvent.Finished({
							repositoryId: "repo-1",
							operation: "fetch",
							succeeded: false,
							revision: 3,
						}),
					}),
				);

				expect(readOperationGate(story.model, "repo-1")).toEqual({
					busy: false,
					operation: null,
				});
				expect(readCompletedOperationRevision(story.model, "repo-1")).toBe(3);
				expect(readOperationGate(story.model, "repo-2")).toEqual({
					busy: true,
					operation: "commit",
				});

				// A stale get_running_operations snapshot with an earlier revision
				// arriving after Finished must not re-lock the repository.
				story.expectNone().subscription(
					"operations",
					OperationStateMessage.ReceivedOperationEvent({
						event: OperationLifecycleEvent.Started({
							repositoryId: "repo-1",
							operation: "fetch",
							revision: 1,
						}),
					}),
				);
				expect(readOperationGate(story.model, "repo-1")).toEqual({
					busy: false,
					operation: null,
				});
				expect(readCompletedOperationRevision(story.model, "repo-1")).toBe(3);

				story.expectNone().subscription(
					"operations",
					OperationStateMessage.ReceivedOperationEvent({
						event: OperationLifecycleEvent.Finished({
							repositoryId: "repo-2",
							operation: "commit",
							succeeded: true,
							revision: 4,
						}),
					}),
				);

				expect(readOperationGate(story.model, "repo-2")).toEqual({
					busy: false,
					operation: null,
				});
			}),
	);

	it.effect(
		"gates Fetch and Stash controls in a tab while commit runs and leaves other tabs unaffected (AC-071)",
		() =>
			Effect.gen(function* () {
				const shellScene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				shellScene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: {
								git: "/usr/bin/git",
								gh: null,
								paradev: null,
								pathSource: "loginShell",
							},
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: {
								tabs: [
									{
										status: "open",
										id: "tab-1",
										repository: { id: "repo-1", name: "canopy" },
									},
									{
										status: "open",
										id: "tab-2",
										repository: { id: "repo-2", name: "other" },
									},
								],
								activeTabId: "tab-1",
								revision: 1,
							},
						}),
					)
					.expect(HtmlLocator.role("button", { name: "Fetch" }))
					.toBeDisabled();

				const stashScene = yield* HtmlScene.make(StashDetailPanel, {
					repositoryId: "repo-1",
					stash: {
						hash: "3333333333333333333333333333333333333333",
						baseCommit: "1111111111111111111111111111111111111111",
						message: "WIP on main: wip",
						timestamp: 1_733_600_100,
						selector: "refs/stash@{0}",
					},
					hasBaseCommit: true,
				});
				stashScene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(HtmlLocator.role("button", { name: "Apply" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: "Pop" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: /^Drop/u }))
					.toBeDisabled();

				const otherTabStashScene = yield* HtmlScene.make(StashDetailPanel, {
					repositoryId: "repo-2",
					stash: {
						hash: "4444444444444444444444444444444444444444",
						baseCommit: "1111111111111111111111111111111111111111",
						message: "WIP on other: wip",
						timestamp: 1_733_600_100,
						selector: "refs/stash@{0}",
					},
					hasBaseCommit: true,
				});
				otherTabStashScene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(HtmlLocator.role("button", { name: "Apply" }))
					.toBeDisabled(false)
					.expect(HtmlLocator.role("button", { name: "Pop" }))
					.toBeDisabled(false)
					.expect(HtmlLocator.role("button", { name: /^Drop/u }))
					.toBeDisabled(false);
			}),
	);
});
