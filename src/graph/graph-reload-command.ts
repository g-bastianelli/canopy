import { Effect, Schema, Stream } from "effect";
import { Command } from "effect/ui";
import type { HistoryPage } from "../ipc/bindings";
import { GraphIpc } from "./graph-ipc";
import { GraphViewMessage } from "./graph-view-model";

export class ReloadGraphPages extends Command.Service<ReloadGraphPages>()(
	"graph/ReloadGraphPages",
	{
		args: {
			repositoryId: Schema.String,
			pageCount: Schema.Finite,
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
				readonly pageCount: number;
				readonly generation: number;
			}) =>
				Effect.gen(function* () {
					const snapshot = yield* ipc.getGraphSnapshot(args.repositoryId);
					const extraPages: Array<HistoryPage> = [];
					let hasMore = snapshot.history.hasMore;
					let nextOffset = snapshot.history.nextOffset;
					for (
						let pageIndex = 1;
						pageIndex < args.pageCount && hasMore && nextOffset !== null;
						pageIndex += 1
					) {
						const page = yield* ipc.getGraphHistoryPage(
							args.repositoryId,
							nextOffset,
							snapshot.history.pageSize,
						);
						extraPages.push(page);
						hasMore = page.hasMore;
						nextOffset = page.nextOffset;
					}
					return { snapshot, extraPages };
				}).pipe(
					Effect.match({
						onSuccess: ({ snapshot, extraPages }) =>
							GraphViewMessage.SucceededReloadGraph({
								snapshot,
								extraPages,
								generation: args.generation,
							}),
						onFailure: (error) =>
							GraphViewMessage.FailedReloadGraph({
								error,
								generation: args.generation,
							}),
					}),
				);
		}),
	);
}

export const repositoryChangesStream = Stream.unwrap(
	Effect.gen(function* () {
		const ipc = yield* GraphIpc;
		return ipc.repositoryChanges.pipe(
			Stream.map((event) =>
				GraphViewMessage.ReceivedRepositoryChanged({
					repositoryId: event.repositoryId,
				}),
			),
		);
	}),
);
