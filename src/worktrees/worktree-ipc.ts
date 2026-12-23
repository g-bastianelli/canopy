import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	CommandError,
	OpenWorktreeResult,
	RepositoryId,
	SelectionSessionId,
	WorktreeDestination,
} from "../ipc/bindings";
import { toCommandError } from "../ipc/command-error";
import { OpenWorktreeResultSchema } from "./worktree-ipc-schemas";

export interface WorktreeTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
}

export interface WorktreeService {
	readonly openWorktree: (
		repositoryId: RepositoryId,
		worktreePath: string,
		destination: WorktreeDestination,
		selectionSession: Effect.Effect<SelectionSessionId, CommandError>,
	) => Effect.Effect<OpenWorktreeResult, CommandError>;
}

export function makeWorktreeService(
	transport: WorktreeTransport,
): WorktreeService {
	return {
		openWorktree: (
			repositoryId,
			worktreePath,
			destination,
			selectionSession,
		) => {
			const fallbackMessage = `Could not open worktree \`${worktreePath}\`.`;
			const session: Effect.Effect<SelectionSessionId | null, CommandError> =
				destination === "canopy" ? selectionSession : Effect.succeed(null);
			return session.pipe(
				Effect.flatMap((sessionId) =>
					Effect.tryPromise({
						try: () =>
							transport.invoke("open_worktree", {
								repositoryId,
								worktreePath,
								destination,
								selectionSession: sessionId,
							}),
						catch: (cause) => toCommandError(cause, fallbackMessage),
					}),
				),
				Effect.flatMap((raw) =>
					Effect.fromOption(
						Schema.decodeUnknownOption(OpenWorktreeResultSchema)(raw),
					).pipe(
						Effect.mapError(() =>
							toCommandError(
								"Unexpected IPC response from `open_worktree`.",
								fallbackMessage,
							),
						),
					),
				),
			);
		},
	};
}

export class WorktreeIpc extends Context.Service<
	WorktreeIpc,
	WorktreeService
>()("canopy/worktrees/WorktreeIpc") {
	static readonly layerTauri = Layer.succeed(
		WorktreeIpc,
		WorktreeIpc.of(
			makeWorktreeService({
				invoke: (command, args) => tauriInvoke(command, args),
			}),
		),
	);
}
