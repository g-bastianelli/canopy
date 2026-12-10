import { Effect, Schema, Stream } from "effect";
import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
	OperationStateKey,
	OperationStateValue,
	readOperationGate,
} from "../components";
import { OperationLifecycleEvent, RepositoryTabsIpc } from "./tabs-ipc";

export { OperationStateKey, OperationStateValue, readOperationGate };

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
	completedRevisionByRepository: Schema.Record(Schema.String, Schema.Finite),
});

export const OperationStateProvider = Html.component({
	name: "OperationState",
	model: OperationStateModel,
	message: OperationStateMessage,
	shares: {
		key: OperationStateKey,
		value: ({ model }) => ({
			runningByRepository: model.runningByRepository,
			completedRevisionByRepository: model.completedRevisionByRepository,
		}),
		schema: OperationStateValue,
	},
	restore: false,
}).make({
	init: () => ({
		runningByRepository: {},
		revisionByRepository: {},
		completedRevisionByRepository: {},
	}),
	update: {
		ReceivedOperationEvent: ($, { event }) =>
			OperationLifecycleEvent.match(event, {
				Started: ({ repositoryId, operation, revision }) => {
					const seenRevision = $.model.revisionByRepository[repositoryId] ?? 0;
					if (revision <= seenRevision) {
						return $.model;
					}
					return {
						...$.model,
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
						completedRevisionByRepository: {
							...$.model.completedRevisionByRepository,
							[repositoryId]: revision,
						},
					};
				},
			}),
	},
	subscriptions: () => [Subscription.make("operations", operationEventsStream)],
});
