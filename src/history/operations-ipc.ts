import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	CommandError,
	OperationActionResult,
	RepositoryId,
	RepositoryOperation,
} from "../ipc/bindings";
import { toCommandError } from "../ipc/command-error";
import { OperationActionResultSchema } from "./operations-ipc-schemas";

interface OperationsTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
}

interface OperationsService {
	readonly continueOperation: (
		repositoryId: RepositoryId,
		expectedOperation: RepositoryOperation | null,
		expectedOperationIdentity?: string | null,
	) => Effect.Effect<OperationActionResult, CommandError>;
	readonly skipOperation: (
		repositoryId: RepositoryId,
		expectedOperation: RepositoryOperation | null,
		expectedOperationIdentity?: string | null,
	) => Effect.Effect<OperationActionResult, CommandError>;
	readonly abortOperation: (
		repositoryId: RepositoryId,
		expectedOperation: RepositoryOperation | null,
		expectedOperationIdentity?: string | null,
	) => Effect.Effect<OperationActionResult, CommandError>;
}

export function makeOperationsService(
	transport: OperationsTransport,
): OperationsService {
	function invokeAction(
		command: string,
		fallbackMessage: string,
		repositoryId: RepositoryId,
		expectedOperation: RepositoryOperation | null,
		expectedOperationIdentity: string | null = null,
	): Effect.Effect<OperationActionResult, CommandError> {
		return Effect.tryPromise({
			try: () =>
				transport.invoke(command, {
					repositoryId,
					expectedOperation,
					expectedOperationIdentity,
				}),
			catch: (cause) => toCommandError(cause, fallbackMessage),
		}).pipe(
			Effect.flatMap((raw) =>
				Effect.fromOption(
					Schema.decodeUnknownOption(OperationActionResultSchema)(raw),
				).pipe(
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
		continueOperation: (
			repositoryId,
			expectedOperation,
			expectedOperationIdentity = null,
		) =>
			invokeAction(
				"continue_operation",
				"Failed to continue operation.",
				repositoryId,
				expectedOperation,
				expectedOperationIdentity,
			),
		skipOperation: (
			repositoryId,
			expectedOperation,
			expectedOperationIdentity = null,
		) =>
			invokeAction(
				"skip_operation",
				"Failed to skip commit.",
				repositoryId,
				expectedOperation,
				expectedOperationIdentity,
			),
		abortOperation: (
			repositoryId,
			expectedOperation,
			expectedOperationIdentity = null,
		) =>
			invokeAction(
				"abort_operation",
				"Failed to abort operation.",
				repositoryId,
				expectedOperation,
				expectedOperationIdentity,
			),
	};
}

export class OperationsIpc extends Context.Service<
	OperationsIpc,
	OperationsService
>()("canopy/history/OperationsIpc") {
	static readonly layerTauri = Layer.succeed(
		OperationsIpc,
		OperationsIpc.of(
			makeOperationsService({
				invoke: (command, args) => tauriInvoke(command, args),
			}),
		),
	);
}
