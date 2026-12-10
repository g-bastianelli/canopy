import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	CommandError,
	CommitDetail,
	FileDiff,
	RepositoryId,
} from "../ipc/bindings";
import { toCommandError } from "../ipc/command-error";
import {
	CommitDetailSchema,
	FileDiffSchema,
} from "./commit-detail-ipc-schemas";

export interface CommitDetailTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
	readonly writeClipboard: (text: string) => Promise<void>;
}

export interface CommitDetailService {
	readonly getCommitDetail: (
		repositoryId: RepositoryId,
		commitHash: string,
	) => Effect.Effect<CommitDetail, CommandError>;
	readonly getCommitFileDiff: (
		repositoryId: RepositoryId,
		commitHash: string,
		pathBytes: ReadonlyArray<number>,
		oldPathBytes: ReadonlyArray<number> | null,
	) => Effect.Effect<FileDiff, CommandError>;
	readonly copyText: (text: string) => Effect.Effect<void, CommandError>;
}

export function makeCommitDetailService(
	transport: CommitDetailTransport,
): CommitDetailService {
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
		getCommitDetail: (repositoryId, commitHash) =>
			invokeAndDecode(
				"get_commit_detail",
				CommitDetailSchema,
				"Failed to load commit detail.",
				{ repositoryId, commitHash },
			),
		getCommitFileDiff: (repositoryId, commitHash, pathBytes, oldPathBytes) =>
			invokeAndDecode(
				"get_commit_file_diff",
				FileDiffSchema,
				"Failed to load file diff.",
				{ repositoryId, commitHash, pathBytes, oldPathBytes },
			),
		copyText: (text) =>
			Effect.tryPromise({
				try: () => transport.writeClipboard(text),
				catch: (cause) =>
					toCommandError(cause, "Could not copy commit hash to clipboard."),
			}),
	};
}

export class CommitDetailIpc extends Context.Service<
	CommitDetailIpc,
	CommitDetailService
>()("canopy/commit-detail/CommitDetailIpc") {
	static readonly layerTauri = Layer.succeed(
		CommitDetailIpc,
		CommitDetailIpc.of(
			makeCommitDetailService({
				invoke: (command, args) => tauriInvoke(command, args),
				writeClipboard: async (text) => {
					const clipboard: Clipboard | undefined =
						typeof navigator !== "undefined" ? navigator.clipboard : undefined;
					if (clipboard === undefined) {
						throw new Error("Webview clipboard API is unavailable.");
					}
					await clipboard.writeText(text);
				},
			}),
		),
	);
}
