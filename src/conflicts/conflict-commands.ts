import { Effect, Schema } from "effect";
import { Command } from "effect/ui";
import type { ConflictFile, ConflictResolution } from "../ipc/bindings";
import {
	ConflictResolutionSchema,
	ConflictViewMessage,
} from "./conflict-view-model";
import { ConflictsIpc } from "./conflicts-ipc";

export function buildWholeFileResolveCmd(
	repositoryId: string,
	file: ConflictFile,
	resolution: ConflictResolution,
) {
	return ResolveConflictFile.make({
		repositoryId,
		pathBytes: file.pathBytes,
		expectedVersion: file.version,
		resolution,
	});
}

export class LoadConflictFile extends Command.Service<LoadConflictFile>()(
	"conflicts/LoadConflictFile",
	{
		args: {
			repositoryId: Schema.String,
			pathBytes: Schema.Array(Schema.Finite),
			generation: Schema.Finite,
		},
		success: ConflictViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* ConflictsIpc;
			return (args: {
				readonly repositoryId: string;
				readonly pathBytes: ReadonlyArray<number>;
				readonly generation: number;
			}) =>
				ipc.getConflictFile(args.repositoryId, args.pathBytes).pipe(
					Effect.match({
						onSuccess: (file) =>
							ConflictViewMessage.SucceededLoad({
								file,
								generation: args.generation,
							}),
						onFailure: (error) =>
							ConflictViewMessage.FailedLoad({
								error,
								generation: args.generation,
							}),
					}),
				);
		}),
	);
}

export class ResolveConflictFile extends Command.Service<ResolveConflictFile>()(
	"conflicts/ResolveConflictFile",
	{
		args: {
			repositoryId: Schema.String,
			pathBytes: Schema.Array(Schema.Finite),
			expectedVersion: Schema.String,
			resolution: ConflictResolutionSchema,
		},
		success: ConflictViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* ConflictsIpc;
			return (args: {
				readonly repositoryId: string;
				readonly pathBytes: ReadonlyArray<number>;
				readonly expectedVersion: string;
				readonly resolution: ConflictResolution;
			}) =>
				ipc
					.resolveConflictFile(
						args.repositoryId,
						args.pathBytes,
						args.expectedVersion,
						args.resolution,
					)
					.pipe(
						Effect.match({
							onSuccess: (result) =>
								ConflictViewMessage.SucceededResolve({ result }),
							onFailure: (error) =>
								ConflictViewMessage.FailedResolve({ error }),
						}),
					);
		}),
	);
}
