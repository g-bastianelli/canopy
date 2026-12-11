import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Story } from "effect/ui/testing";
import type { CommandError } from "../ipc/bindings";
import { SyncEvent } from "./sync-ipc-schemas";
import {
	clearRepositorySyncMapEntry,
	pruneRepositorySyncMapEntries,
	readRepositorySyncState,
	setRepositorySyncMapEntry,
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
					pullTarget: null,
					pushTarget: null,
					statusRevision: 0,
					triggerRevision: 0,
					pullTargetRevision: 0,
					pushTargetRevision: 0,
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
					pullTarget: null,
					pushTarget: null,
					statusRevision: 0,
					triggerRevision: 1,
					pullTargetRevision: 0,
					pushTargetRevision: 0,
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
					pullTarget: null,
					pushTarget: null,
					statusRevision: 2,
					triggerRevision: 1,
					pullTargetRevision: 0,
					pushTargetRevision: 0,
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
					pullTarget: null,
					pushTarget: null,
					statusRevision: 3,
					triggerRevision: 1,
					pullTargetRevision: 0,
					pushTargetRevision: 0,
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
					pullTarget: null,
					pushTarget: null,
					statusRevision: 5,
					triggerRevision: 2,
					pullTargetRevision: 0,
					pushTargetRevision: 0,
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
					pullTarget: null,
					pushTarget: null,
					statusRevision: 8,
					triggerRevision: 9,
					pullTargetRevision: 0,
					pushTargetRevision: 0,
				});

				// Pull targets update monotonically per repository.
				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.PullTargetUpdated({
							repositoryId: "repo-1",
							target: {
								kind: "available",
								branch: "main",
								upstream: "origin/main",
							},
							revision: 3,
						}),
					}),
				);
				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.PullTargetUpdated({
							repositoryId: "repo-1",
							target: { kind: "detached" },
							revision: 2,
						}),
					}),
				);
				expect(
					readRepositorySyncState(story.model, "repo-1").pullTarget,
				).toEqual({
					kind: "available",
					branch: "main",
					upstream: "origin/main",
				});

				// Push targets update monotonically per repository.
				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.PushTargetUpdated({
							repositoryId: "repo-1",
							target: {
								kind: "singleRemote",
								branch: "main",
								branchIdentity: "6d61696e",
								remote: "origin",
								remoteIdentity: "6f726967696e",
							},
							revision: 3,
						}),
					}),
				);
				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.PushTargetUpdated({
							repositoryId: "repo-1",
							target: { kind: "noRemote" },
							revision: 2,
						}),
					}),
				);
				expect(
					readRepositorySyncState(story.model, "repo-1").pushTarget,
				).toEqual({
					kind: "singleRemote",
					branch: "main",
					branchIdentity: "6d61696e",
					remote: "origin",
					remoteIdentity: "6f726967696e",
				});

				// Closing repo-1 removes it from byRepository so downstream state evicts it.
				story.expectNone().subscription(
					"sync",
					SyncStateMessage.ReceivedSyncEvent({
						event: SyncEvent.RepositoryClosed({ repositoryId: "repo-1" }),
					}),
				);
				expect("repo-1" in story.model.byRepository).toBe(false);
				expect("repo-2" in story.model.byRepository).toBe(true);

				// Late events captured before close must not recreate repo-1.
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
				expect("repo-1" in story.model.byRepository).toBe(false);
			}),
	);

	it("sets, clears, and prunes per-repository sync map entries", () => {
		const one = setRepositorySyncMapEntry({}, "repo-1", sampleError);
		const two = setRepositorySyncMapEntry(one, "repo-2", sampleError);
		expect(Object.keys(two)).toEqual(["repo-1", "repo-2"]);

		const cleared = clearRepositorySyncMapEntry(two, "repo-1");
		expect(Object.keys(cleared)).toEqual(["repo-2"]);

		const pruned = pruneRepositorySyncMapEntries(two, new Set(["repo-1"]));
		expect(Object.keys(pruned)).toEqual(["repo-1"]);
	});
});
