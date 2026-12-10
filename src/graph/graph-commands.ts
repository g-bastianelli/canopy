import { Effect, Schema } from "effect";
import { Command } from "effect/ui";
import { GraphIpc } from "./graph-ipc";
import { GraphViewMessage } from "./graph-view-model";

export class LoadGraphSnapshot extends Command.Service<LoadGraphSnapshot>()(
	"graph/LoadGraphSnapshot",
	{
		args: {
			repositoryId: Schema.String,
			generation: Schema.Finite,
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* GraphIpc;
			return (args: {
				readonly repositoryId: string;
				readonly generation: number;
			}) =>
				ipc.getGraphSnapshot(args.repositoryId).pipe(
					Effect.match({
						onSuccess: (snapshot) =>
							GraphViewMessage.SucceededLoadSnapshot({
								snapshot,
								generation: args.generation,
							}),
						onFailure: (error) =>
							GraphViewMessage.FailedLoadSnapshot({
								error,
								generation: args.generation,
							}),
					}),
				);
		}),
	);
}

export class LoadNextHistoryPage extends Command.Service<LoadNextHistoryPage>()(
	"graph/LoadNextHistoryPage",
	{
		args: {
			repositoryId: Schema.String,
			offset: Schema.Finite,
			generation: Schema.Finite,
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* GraphIpc;
			return (args: {
				readonly repositoryId: string;
				readonly offset: number;
				readonly generation: number;
			}) =>
				ipc.getGraphHistoryPage(args.repositoryId, args.offset).pipe(
					Effect.match({
						onSuccess: (page) =>
							GraphViewMessage.SucceededLoadNextPage({
								page,
								generation: args.generation,
							}),
						onFailure: (error) =>
							GraphViewMessage.FailedLoadNextPage({
								error,
								generation: args.generation,
							}),
					}),
				);
		}),
	);
}
