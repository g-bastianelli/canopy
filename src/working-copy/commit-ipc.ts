import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	AmendContext,
	CommandError,
	CommitResult,
	RepositoryId,
} from "../ipc/bindings";
import { toCommandError } from "../ipc/command-error";
import { AmendContextSchema, CommitResultSchema } from "./commit-ipc-schemas";

export interface CommitTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
}

export interface CommitService {
	readonly getAmendContext: (
		repositoryId: RepositoryId,
	) => Effect.Effect<AmendContext, CommandError>;
	readonly createCommit: (
		repositoryId: RepositoryId,
		summary: string,
		description: string,
		amend: boolean,
		expectedHeadHash: string | null,
	) => Effect.Effect<CommitResult, CommandError>;
}

export function makeCommitService(transport: CommitTransport): CommitService {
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
		getAmendContext: (repositoryId) =>
			invokeAndDecode(
				"get_amend_context",
				AmendContextSchema,
				"Could not inspect the last commit for amending.",
				{ repositoryId },
			),
		createCommit: (
			repositoryId,
			summary,
			description,
			amend,
			expectedHeadHash,
		) =>
			invokeAndDecode(
				"create_commit",
				CommitResultSchema,
				amend ? "Could not amend the commit." : "Could not create the commit.",
				{ repositoryId, summary, description, amend, expectedHeadHash },
			),
	};
}

export class CommitIpc extends Context.Service<CommitIpc, CommitService>()(
	"canopy/working-copy/CommitIpc",
) {
	static readonly layerTauri = Layer.succeed(
		CommitIpc,
		CommitIpc.of(
			makeCommitService({
				invoke: (command, args) => tauriInvoke(command, args),
			}),
		),
	);
}
