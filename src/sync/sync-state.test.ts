import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Story } from "effect/ui/testing";
import type { CommandError } from "../ipc/bindings";
import { SyncEvent } from "./sync-ipc-schemas";
import {
	clearRepositoryFetchError,
	pruneRepositoryFetchErrors,
	readRepositorySyncState,
	setRepositoryFetchError,
	SyncStateMessage,
	SyncStateProvider,
} from "./sync-state";

const sampleError: CommandError = {
	message: "fatal: Could not read from remote repository.",
	output: "fatal: Could not read from remote repository.",
	command: "git fetch --all --prune",
	exitCode: 128,
	failureClass: { kind: "Other" },
};

describe("SyncStateProvider Story", () => {
	it.effect(
		"tracks auto-fetch status, failures, and D3 sync triggers monotonically per repository",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(SyncStateProvider, {});
				expect(story.subscriptions).toEqual(["sync"]);
				expect(readRepositorySyncState(story.model, "repo-1")).toEqual({
					autoFetch: { state: "idle" },
					lastTrigger: null,
					statusRevision: 0,
					triggerRevision: 0,
				});

				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.SyncTriggered({
							repositoryId: "repo-1",
							trigger: "tabOpen",
							revision: 1,
						}),
					}),
				);
				expect(readRepositorySyncState(story.model, "repo-1")).toEqual({
					autoFetch: { state: "idle" },
					lastTrigger: "tabOpen",
					statusRevision: 0,
					triggerRevision: 1,
				});

				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.AutoFetchStatus({
							repositoryId: "repo-1",
							status: { state: "running" },
							revision: 2,
						}),
					}),
				);
				expect(readRepositorySyncState(story.model, "repo-1")).toEqual({
					autoFetch: { state: "running" },
					lastTrigger: "tabOpen",
					statusRevision: 2,
					triggerRevision: 1,
				});

				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.AutoFetchStatus({
							repositoryId: "repo-1",
							status: { state: "failed", error: sampleError },
							revision: 3,
						}),
					}),
				);
				expect(readRepositorySyncState(story.model, "repo-1")).toEqual({
					autoFetch: { state: "failed", error: sampleError },
					lastTrigger: "tabOpen",
					statusRevision: 3,
					triggerRevision: 1,
				});

				// Stale hydrated event must not overwrite newer failure state.
				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.AutoFetchStatus({
							repositoryId: "repo-1",
							status: { state: "idle" },
							revision: 1,
						}),
					}),
				);
				expect(
					readRepositorySyncState(story.model, "repo-1").autoFetch,
				).toEqual({
					state: "failed",
					error: sampleError,
				});

				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.SyncTriggered({
							repositoryId: "repo-1",
							trigger: "manualFetch",
							revision: 4,
						}),
					}),
				);
				expect(readRepositorySyncState(story.model, "repo-1").lastTrigger).toBe(
					"manualFetch",
				);
			}),
	);

	it.effect(
		"tracks status and trigger revisions independently across hydration orderings",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(SyncStateProvider, {});

				// Newer status hydrated before older trigger must still preserve the trigger.
				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.AutoFetchStatus({
							repositoryId: "repo-1",
							status: { state: "running" },
							revision: 5,
						}),
					}),
				);
				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.SyncTriggered({
							repositoryId: "repo-1",
							trigger: "tabOpen",
							revision: 2,
						}),
					}),
				);
				expect(readRepositorySyncState(story.model, "repo-1")).toEqual({
					autoFetch: { state: "running" },
					lastTrigger: "tabOpen",
					statusRevision: 5,
					triggerRevision: 2,
				});

				// Newer trigger arriving before hydrated status must not suppress the status failure.
				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.SyncTriggered({
							repositoryId: "repo-2",
							trigger: "autoFetch",
							revision: 9,
						}),
					}),
				);
				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.AutoFetchStatus({
							repositoryId: "repo-2",
							status: { state: "failed", error: sampleError },
							revision: 8,
						}),
					}),
				);
				expect(readRepositorySyncState(story.model, "repo-2")).toEqual({
					autoFetch: { state: "failed", error: sampleError },
					lastTrigger: "autoFetch",
					statusRevision: 8,
					triggerRevision: 9,
				});
			}),
	);

	it("sets, clears, and prunes per-repository fetch errors", () => {
		const one = setRepositoryFetchError({}, "repo-1", sampleError);
		const two = setRepositoryFetchError(one, "repo-2", sampleError);
		expect(Object.keys(two)).toEqual(["repo-1", "repo-2"]);

		const cleared = clearRepositoryFetchError(two, "repo-1");
		expect(Object.keys(cleared)).toEqual(["repo-2"]);

		const pruned = pruneRepositoryFetchErrors(two, new Set(["repo-1"]));
		expect(Object.keys(pruned)).toEqual(["repo-1"]);
	});
});
