import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/ui";
import { StashIpc } from "../working-copy";
import { GraphViewMessage } from "./graph-view-model";

export class CreateStash extends Command.Service<CreateStash>()(
	"graph/CreateStash",
	{
		args: {
			repositoryId: Schema.String,
			message: Schema.NullOr(Schema.String),
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* StashIpc;
			return (args: {
				readonly repositoryId: string;
				readonly message: string | null;
			}) =>
				ipc.createStash(args.repositoryId, args.message).pipe(
					Effect.match({
						onSuccess: (result) =>
							GraphViewMessage.SucceededCreateStash({ result }),
						onFailure: (error) => GraphViewMessage.FailedCreateStash({ error }),
					}),
				);
		}),
	);
}

export class ApplyStash extends Command.Service<ApplyStash>()(
	"graph/ApplyStash",
	{
		args: {
			repositoryId: Schema.String,
			stashHash: Schema.String,
			stashSelector: Schema.NullOr(Schema.String),
			stashMessage: Schema.NullOr(Schema.String),
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* StashIpc;
			return (args: {
				readonly repositoryId: string;
				readonly stashHash: string;
				readonly stashSelector: string | null;
				readonly stashMessage: string | null;
			}) =>
				ipc
					.applyStash(
						args.repositoryId,
						args.stashHash,
						args.stashSelector,
						args.stashMessage,
					)
					.pipe(
						Effect.match({
							onSuccess: (result) =>
								GraphViewMessage.SucceededApplyStash({
									actionLabel: "Apply stash",
									result,
								}),
							onFailure: (error) =>
								GraphViewMessage.FailedApplyStash({
									actionLabel: "Apply stash",
									error,
								}),
						}),
					);
		}),
	);
}

export class PopStash extends Command.Service<PopStash>()("graph/PopStash", {
	args: {
		repositoryId: Schema.String,
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.NullOr(Schema.String),
	},
	success: GraphViewMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* StashIpc;
			return (args: {
				readonly repositoryId: string;
				readonly stashHash: string;
				readonly stashSelector: string | null;
				readonly stashMessage: string | null;
			}) =>
				ipc
					.popStash(
						args.repositoryId,
						args.stashHash,
						args.stashSelector,
						args.stashMessage,
					)
					.pipe(
						Effect.match({
							onSuccess: (result) =>
								GraphViewMessage.SucceededApplyStash({
									actionLabel: "Pop stash",
									result,
								}),
							onFailure: (error) =>
								GraphViewMessage.FailedApplyStash({
									actionLabel: "Pop stash",
									error,
								}),
						}),
					);
		}),
	);
}

export class DropStash extends Command.Service<DropStash>()("graph/DropStash", {
	args: {
		repositoryId: Schema.String,
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.NullOr(Schema.String),
	},
	success: GraphViewMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* StashIpc;
			return (args: {
				readonly repositoryId: string;
				readonly stashHash: string;
				readonly stashSelector: string | null;
				readonly stashMessage: string | null;
			}) =>
				ipc
					.dropStash(
						args.repositoryId,
						args.stashHash,
						args.stashSelector,
						args.stashMessage,
					)
					.pipe(
						Effect.match({
							onSuccess: (result) =>
								GraphViewMessage.SucceededDropStash({ result }),
							onFailure: (error) => GraphViewMessage.FailedDropStash({ error }),
						}),
					);
		}),
	);
}

export class AbortStashApply extends Command.Service<AbortStashApply>()(
	"graph/AbortStashApply",
	{
		args: {
			repositoryId: Schema.String,
			stashHash: Schema.String,
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* StashIpc;
			return (args: {
				readonly repositoryId: string;
				readonly stashHash: string;
			}) =>
				ipc.abortStashApply(args.repositoryId, args.stashHash).pipe(
					Effect.match({
						onSuccess: () =>
							GraphViewMessage.FinishedAbortStashApply({ error: null }),
						onFailure: (error) =>
							GraphViewMessage.FinishedAbortStashApply({ error }),
					}),
				);
		}),
	);
}

export const graphStashCommandLayers = Layer.mergeAll(
	CreateStash.layer,
	ApplyStash.layer,
	PopStash.layer,
	DropStash.layer,
	AbortStashApply.layer,
).pipe(Layer.provideMerge(StashIpc.layerTauri));
