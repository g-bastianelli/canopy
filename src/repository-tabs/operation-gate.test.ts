import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Story } from "effect/ui/testing";
import {
	OperationStateMessage,
	OperationStateProvider,
	readOperationGate,
} from "./operation-gate";
import { readCompletedOperationRevision } from "../components";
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
});
