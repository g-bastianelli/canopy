import { Effect, Schema, Stream } from "effect";
import { Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type { RepositoryId } from "../ipc/bindings";
import { OperationLifecycleEvent, RepositoryTabsIpc } from "./tabs-ipc";

export const OperationStateValue = Schema.Struct({
	runningByRepository: Schema.Record(Schema.String, Schema.String),
});
export type OperationStateValue = typeof OperationStateValue.Type;

export interface OperationGate {
	readonly busy: boolean;
	readonly operation: string | null;
}

/**
 * Shared key for reading the per-repository operation gate across mutating
 * controls in any tab (AC-071, AC-016).
 */
export const OperationStateKey = Component.sharedKey({
	name: "OperationState",
	schema: OperationStateValue,
});

export function readOperationGate(
	state: OperationStateValue,
	repositoryId: RepositoryId,
): OperationGate {
	const operation = state.runningByRepository[repositoryId] ?? null;
	return {
		busy: operation !== null,
		operation,
	};
}

export const OperationStateMessage = UiSchema.TaggedEnum({
	ReceivedOperationEvent: { event: OperationLifecycleEvent },
});
export type OperationStateMessage = typeof OperationStateMessage.Type;

const operationEventsStream = Stream.unwrap(
	Effect.gen(function* () {
		const ipc = yield* RepositoryTabsIpc;
		return ipc.operationEvents.pipe(
			Stream.map((event) =>
				OperationStateMessage.ReceivedOperationEvent({ event }),
			),
		);
	}),
);

function setRunningOperation(
	runningByRepository: Readonly<Record<string, string>>,
	repositoryId: string,
	operation: string,
): Record<string, string> {
	return {
		...runningByRepository,
		[repositoryId]: operation,
	};
}

function clearRunningOperation(
	runningByRepository: Readonly<Record<string, string>>,
	repositoryId: string,
): Record<string, string> {
	const next: Record<string, string> = {};
	for (const [id, op] of Object.entries(runningByRepository)) {
		if (id !== repositoryId) {
			next[id] = op;
		}
	}
	return next;
}

const OperationStateModel = Schema.Struct({
	runningByRepository: Schema.Record(Schema.String, Schema.String),
	revisionByRepository: Schema.Record(Schema.String, Schema.Finite),
});

export const OperationStateProvider = Html.component({
	name: "OperationState",
	model: OperationStateModel,
	message: OperationStateMessage,
	shares: {
		key: OperationStateKey,
		value: ({ model }) => ({ runningByRepository: model.runningByRepository }),
		schema: OperationStateValue,
	},
	restore: false,
}).make({
	init: () => ({ runningByRepository: {}, revisionByRepository: {} }),
	update: {
		ReceivedOperationEvent: ($, { event }) =>
			OperationLifecycleEvent.match(event, {
				Started: ({ repositoryId, operation, revision }) => {
					const seenRevision = $.model.revisionByRepository[repositoryId] ?? 0;
					if (revision <= seenRevision) {
						return $.model;
					}
					return {
						runningByRepository: setRunningOperation(
							$.model.runningByRepository,
							repositoryId,
							operation,
						),
						revisionByRepository: {
							...$.model.revisionByRepository,
							[repositoryId]: revision,
						},
					};
				},
				Finished: ({ repositoryId, revision }) => {
					const seenRevision = $.model.revisionByRepository[repositoryId] ?? 0;
					if (revision <= seenRevision) {
						return $.model;
					}
					return {
						runningByRepository: clearRunningOperation(
							$.model.runningByRepository,
							repositoryId,
						),
						revisionByRepository: {
							...$.model.revisionByRepository,
							[repositoryId]: revision,
						},
					};
				},
			}),
	},
	subscriptions: () => [Subscription.make("operations", operationEventsStream)],
});
