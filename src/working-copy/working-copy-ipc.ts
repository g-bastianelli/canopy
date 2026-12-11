import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	CommandError,
	DiffLineRef,
	DiscardTarget,
	DiscardUnstagedResult,
	RepositoryId,
	WorkingCopyFileDiff,
	WorkingCopySide,
	WorkingCopyStatus,
} from "../ipc/bindings";
import { toCommandError } from "../ipc/command-error";
import {
	DiscardUnstagedResultSchema,
	WorkingCopyFileDiffSchema,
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
	readonly getWorkingCopyFileDiff: (
		repositoryId: RepositoryId,
		side: WorkingCopySide,
		pathBytes: ReadonlyArray<number>,
		oldPathBytes: ReadonlyArray<number> | null,
	) => Effect.Effect<WorkingCopyFileDiff, CommandError>;
	readonly stageFile: (
		repositoryId: RepositoryId,
		pathBytes: ReadonlyArray<number>,
		oldPathBytes: ReadonlyArray<number> | null,
	) => Effect.Effect<void, CommandError>;
	readonly unstageFile: (
		repositoryId: RepositoryId,
		pathBytes: ReadonlyArray<number>,
		oldPathBytes: ReadonlyArray<number> | null,
	) => Effect.Effect<void, CommandError>;
	readonly stageLines: (
		repositoryId: RepositoryId,
		pathBytes: ReadonlyArray<number>,
		selectedLines: ReadonlyArray<DiffLineRef>,
		expectedFingerprint: string,
	) => Effect.Effect<void, CommandError>;
	readonly unstageLines: (
		repositoryId: RepositoryId,
		pathBytes: ReadonlyArray<number>,
		oldPathBytes: ReadonlyArray<number> | null,
		selectedLines: ReadonlyArray<DiffLineRef>,
		expectedFingerprint: string,
	) => Effect.Effect<void, CommandError>;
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

	function invokeVoid(
		command: string,
		fallbackMessage: string,
		args: Record<string, unknown>,
	): Effect.Effect<void, CommandError> {
		return Effect.tryPromise({
			try: () => transport.invoke(command, args),
			catch: (cause) => toCommandError(cause, fallbackMessage),
		}).pipe(Effect.asVoid);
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
		getWorkingCopyFileDiff: (repositoryId, side, pathBytes, oldPathBytes) =>
			invokeAndDecode(
				"get_working_copy_file_diff",
				WorkingCopyFileDiffSchema,
				"Failed to load working-copy file diff.",
				{ repositoryId, side, pathBytes, oldPathBytes },
			),
		stageFile: (repositoryId, pathBytes, oldPathBytes) =>
			invokeVoid("stage_file", "Failed to stage file.", {
				repositoryId,
				pathBytes,
				oldPathBytes,
			}),
		unstageFile: (repositoryId, pathBytes, oldPathBytes) =>
			invokeVoid("unstage_file", "Failed to unstage file.", {
				repositoryId,
				pathBytes,
				oldPathBytes,
			}),
		stageLines: (repositoryId, pathBytes, selectedLines, expectedFingerprint) =>
			invokeVoid("stage_lines", "Failed to stage selected lines.", {
				repositoryId,
				pathBytes,
				selectedLines,
				expectedFingerprint,
			}),
		unstageLines: (
			repositoryId,
			pathBytes,
			oldPathBytes,
			selectedLines,
			expectedFingerprint,
		) =>
			invokeVoid("unstage_lines", "Failed to unstage selected lines.", {
				repositoryId,
				pathBytes,
				oldPathBytes,
				selectedLines,
				expectedFingerprint,
			}),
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
