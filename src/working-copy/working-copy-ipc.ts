import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	CommandError,
	DiscardTarget,
	DiscardUnstagedResult,
	RepositoryId,
	WorkingCopyStatus,
} from "../ipc/bindings";
import { toCommandError } from "../ipc/command-error";
import {
	DiscardUnstagedResultSchema,
	WorkingCopyStatusSchema,
} from "./working-copy-ipc-schemas";

export interface WorkingCopyTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
}

export interface WorkingCopyService {
	readonly getWorkingCopyStatus: (
		repositoryId: RepositoryId,
	) => Effect.Effect<WorkingCopyStatus, CommandError>;
	readonly discardUnstagedChanges: (
		repositoryId: RepositoryId,
		targets: ReadonlyArray<DiscardTarget>,
	) => Effect.Effect<DiscardUnstagedResult, CommandError>;
}

export function makeWorkingCopyService(
	transport: WorkingCopyTransport,
): WorkingCopyService {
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
		getWorkingCopyStatus: (repositoryId) =>
			invokeAndDecode(
				"get_working_copy_status",
				WorkingCopyStatusSchema,
				"Failed to load working-copy status.",
				{ repositoryId },
			),
		discardUnstagedChanges: (repositoryId, targets) =>
			invokeAndDecode(
				"discard_unstaged_changes",
				DiscardUnstagedResultSchema,
				"Failed to discard unstaged changes.",
				{ repositoryId, targets },
			),
	};
}

export class WorkingCopyIpc extends Context.Service<
	WorkingCopyIpc,
	WorkingCopyService
>()("canopy/working-copy/WorkingCopyIpc") {
	static readonly layerTauri = Layer.succeed(
		WorkingCopyIpc,
		WorkingCopyIpc.of(
			makeWorkingCopyService({
				invoke: (command, args) => tauriInvoke(command, args),
			}),
		),
	);
}
