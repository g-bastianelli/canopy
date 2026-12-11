import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/ui";
import { CommandErrorSchema } from "../ipc/command-error";
import { OperationsIpc } from "./operations-ipc";
import {
	type ActiveRepositoryOperation,
	ActiveRepositoryOperationSchema,
	OperationActionResultSchema,
} from "./operations-ipc-schemas";

export class ContinueOperation extends Command.Service<ContinueOperation>()(
	"history/ContinueOperation",
	{
		args: {
			repositoryId: Schema.String,
			expectedOperation: ActiveRepositoryOperationSchema,
			expectedOperationIdentity: Schema.NullOr(Schema.String),
		},
		success: OperationActionResultSchema,
		error: CommandErrorSchema,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* OperationsIpc;
			return (args: {
				readonly repositoryId: string;
				readonly expectedOperation: ActiveRepositoryOperation;
				readonly expectedOperationIdentity: string | null;
			}) =>
				ipc.continueOperation(
					args.repositoryId,
					args.expectedOperation,
					args.expectedOperationIdentity,
				);
		}),
	);
}

export class SkipOperation extends Command.Service<SkipOperation>()(
	"history/SkipOperation",
	{
		args: {
			repositoryId: Schema.String,
			expectedOperation: ActiveRepositoryOperationSchema,
			expectedOperationIdentity: Schema.NullOr(Schema.String),
		},
		success: OperationActionResultSchema,
		error: CommandErrorSchema,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* OperationsIpc;
			return (args: {
				readonly repositoryId: string;
				readonly expectedOperation: ActiveRepositoryOperation;
				readonly expectedOperationIdentity: string | null;
			}) =>
				ipc.skipOperation(
					args.repositoryId,
					args.expectedOperation,
					args.expectedOperationIdentity,
				);
		}),
	);
}

export class AbortOperation extends Command.Service<AbortOperation>()(
	"history/AbortOperation",
	{
		args: {
			repositoryId: Schema.String,
			expectedOperation: ActiveRepositoryOperationSchema,
			expectedOperationIdentity: Schema.NullOr(Schema.String),
		},
		success: OperationActionResultSchema,
		error: CommandErrorSchema,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* OperationsIpc;
			return (args: {
				readonly repositoryId: string;
				readonly expectedOperation: ActiveRepositoryOperation;
				readonly expectedOperationIdentity: string | null;
			}) =>
				ipc.abortOperation(
					args.repositoryId,
					args.expectedOperation,
					args.expectedOperationIdentity,
				);
		}),
	);
}

export const historyOperationCommandLayers = Layer.mergeAll(
	ContinueOperation.layer,
	SkipOperation.layer,
	AbortOperation.layer,
).pipe(Layer.provideMerge(OperationsIpc.layerTauri));
