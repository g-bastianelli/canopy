import { Effect, Schema, Stream } from "effect";
import { Command } from "effect/ui";
import type {
	CommandError,
	HistoryPage,
	WorkingCopyStatus,
} from "../ipc/bindings";
import { EMPTY_WORKING_COPY_STATUS, WorkingCopyIpc } from "../working-copy";
import { GraphIpc } from "./graph-ipc";
import { GraphViewMessage } from "./graph-view-model";

interface WorkingCopyReloadOutcome {
	readonly status: WorkingCopyStatus;
	readonly error: CommandError | null;
}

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
			const workingCopyIpc = yield* WorkingCopyIpc;
			return (args: {
				readonly repositoryId: string;
				readonly pageCount: number;
				readonly generation: number;
			}) => {
				const loadPages = Effect.gen(function* () {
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
				});

				const fetchWorkingCopy = workingCopyIpc
					.getWorkingCopyStatus(args.repositoryId)
					.pipe(
						Effect.match({
							onSuccess: (status): WorkingCopyReloadOutcome => ({
								status,
								error: null,
							}),
							onFailure: (error): WorkingCopyReloadOutcome => ({
								status: EMPTY_WORKING_COPY_STATUS,
								error,
							}),
						}),
					);

				return Effect.all(
					{
						pages: loadPages,
						workingCopyOutcome: fetchWorkingCopy,
					},
					{ concurrency: "unbounded" },
				).pipe(
					Effect.match({
						onSuccess: ({ pages, workingCopyOutcome }) =>
							GraphViewMessage.SucceededReloadGraph({
								snapshot: pages.snapshot,
								extraPages: pages.extraPages,
								workingCopy: workingCopyOutcome.status,
								workingCopyError: workingCopyOutcome.error,
								generation: args.generation,
							}),
						onFailure: (error) =>
							GraphViewMessage.FailedReloadGraph({
								error,
								generation: args.generation,
							}),
					}),
				);
			};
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
