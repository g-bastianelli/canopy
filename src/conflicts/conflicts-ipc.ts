import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	CommandError,
	ConflictFile,
	ConflictResolution,
	RepositoryId,
	ResolveConflictResult,
} from "../ipc/bindings";
import { toCommandError } from "../ipc/command-error";
import {
	ConflictFileSchema,
	ResolveConflictResultSchema,
} from "./conflicts-ipc-schemas";

export interface ConflictsTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
}

export interface ConflictsService {
	readonly getConflictFile: (
		repositoryId: RepositoryId,
		pathBytes: ReadonlyArray<number>,
	) => Effect.Effect<ConflictFile, CommandError>;
	readonly resolveConflictFile: (
		repositoryId: RepositoryId,
		pathBytes: ReadonlyArray<number>,
		expectedVersion: string,
		resolution: ConflictResolution,
	) => Effect.Effect<ResolveConflictResult, CommandError>;
}

export function makeConflictsService(
	transport: ConflictsTransport,
): ConflictsService {
	function invokeAndDecode<
		S extends Schema.Top & { readonly DecodingServices: never },
	>(
		command: string,
		schema: S,
		fallbackMessage: string,
		args: Record<string, unknown>,
	): Effect.Effect<S["Type"], CommandError> {
		return Effect.tryPromise({
			try: () => transport.invoke(command, args),
			catch: (cause) => toCommandError(cause, fallbackMessage),
		}).pipe(
			Effect.flatMap((raw) =>
				Effect.fromOption(Schema.decodeUnknownOption(schema)(raw)).pipe(
					Effect.mapError(() =>
						toCommandError(
							`Unexpected IPC response from \`${command}\`.`,
							fallbackMessage,
						),
					),
				),
			),
		);
	}

	return {
		getConflictFile: (repositoryId, pathBytes) =>
			invokeAndDecode(
				"get_conflict_file",
				ConflictFileSchema,
				"Failed to load conflicted file.",
				{ repositoryId, pathBytes: [...pathBytes] },
			),
		resolveConflictFile: (
			repositoryId,
			pathBytes,
			expectedVersion,
			resolution,
		) =>
			invokeAndDecode(
				"resolve_conflict_file",
				ResolveConflictResultSchema,
				"Failed to resolve conflicted file.",
				{
					repositoryId,
					pathBytes: [...pathBytes],
					expectedVersion,
					resolution,
				},
			),
	};
}

export class ConflictsIpc extends Context.Service<
	ConflictsIpc,
	ConflictsService
>()("canopy/conflicts/ConflictsIpc") {
	static readonly layerTauri = Layer.succeed(
		ConflictsIpc,
		ConflictsIpc.of(
			makeConflictsService({
				invoke: (command, args) => tauriInvoke(command, args),
			}),
		),
	);
}
