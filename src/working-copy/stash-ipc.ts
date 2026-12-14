import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	ApplyStashResult,
	CommandError,
	CreateStashResult,
	DropStashResult,
	RepositoryId,
} from "../ipc/bindings";
import { toCommandError } from "../ipc/command-error";
import {
	ApplyStashResultSchema,
	CreateStashResultSchema,
	DropStashResultSchema,
} from "./stash-ipc-schemas";

export interface StashTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
}

export interface StashService {
	readonly createStash: (
		repositoryId: RepositoryId,
		message?: string | null,
	) => Effect.Effect<CreateStashResult, CommandError>;
	readonly applyStash: (
		repositoryId: RepositoryId,
		stashHash: string,
		stashSelector?: string | null,
		stashMessage?: string | null,
	) => Effect.Effect<ApplyStashResult, CommandError>;
	readonly popStash: (
		repositoryId: RepositoryId,
		stashHash: string,
		stashSelector?: string | null,
		stashMessage?: string | null,
	) => Effect.Effect<ApplyStashResult, CommandError>;
	readonly dropStash: (
		repositoryId: RepositoryId,
		stashHash: string,
		stashSelector?: string | null,
		stashMessage?: string | null,
	) => Effect.Effect<DropStashResult, CommandError>;
	readonly abortStashApply: (
		repositoryId: RepositoryId,
		stashHash: string,
	) => Effect.Effect<null, CommandError>;
}

export function makeStashService(transport: StashTransport): StashService {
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
		createStash: (repositoryId, message = null) =>
			invokeAndDecode(
				"create_stash",
				CreateStashResultSchema,
				"Failed to stash changes.",
				{ repositoryId, message },
			),
		applyStash: (
			repositoryId,
			stashHash,
			stashSelector = null,
			stashMessage = null,
		) =>
			invokeAndDecode(
				"apply_stash",
				ApplyStashResultSchema,
				"Failed to apply stash.",
				{ repositoryId, stashHash, stashSelector, stashMessage },
			),
		popStash: (
			repositoryId,
			stashHash,
			stashSelector = null,
			stashMessage = null,
		) =>
			invokeAndDecode(
				"pop_stash",
				ApplyStashResultSchema,
				"Failed to pop stash.",
				{ repositoryId, stashHash, stashSelector, stashMessage },
			),
		dropStash: (
			repositoryId,
			stashHash,
			stashSelector = null,
			stashMessage = null,
		) =>
			invokeAndDecode(
				"drop_stash",
				DropStashResultSchema,
				"Failed to drop stash.",
				{ repositoryId, stashHash, stashSelector, stashMessage },
			),
		abortStashApply: (repositoryId, stashHash) =>
			invokeAndDecode(
				"abort_stash_apply",
				Schema.Null,
				"Failed to abort stash apply.",
				{ repositoryId, stashHash },
			),
	};
}

export class StashIpc extends Context.Service<StashIpc, StashService>()(
	"canopy/working-copy/StashIpc",
) {
	static readonly layerTauri = Layer.succeed(
		StashIpc,
		StashIpc.of(
			makeStashService({
				invoke: (command, args) => tauriInvoke(command, args),
			}),
		),
	);
}
