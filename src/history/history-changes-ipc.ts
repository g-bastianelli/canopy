import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	CommandError,
	OperationActionResult,
	RebasePlan,
	RepositoryId,
} from "../ipc/bindings";
import { toCommandError } from "../ipc/command-error";
import { RebasePlanSchema } from "./history-changes-ipc-schemas";
import { OperationActionResultSchema } from "./operations-ipc-schemas";

interface HistoryChangesTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
}

interface HistoryChangesService {
	readonly mergeBranch: (
		repositoryId: RepositoryId,
		branchRef: string,
		expectedOid: string,
	) => Effect.Effect<OperationActionResult, CommandError>;
	readonly inspectRebase: (
		repositoryId: RepositoryId,
		ontoRef: string,
	) => Effect.Effect<RebasePlan, CommandError>;
	readonly rebaseCurrentBranch: (
		repositoryId: RepositoryId,
		ontoRef: string,
		expectedHeadOid: string,
		expectedOntoOid: string,
		expectedUpstreamCommitCount: number,
	) => Effect.Effect<OperationActionResult, CommandError>;
	readonly cherryPickCommit: (
		repositoryId: RepositoryId,
		commit: string,
	) => Effect.Effect<OperationActionResult, CommandError>;
}

export function makeHistoryChangesService(
	transport: HistoryChangesTransport,
): HistoryChangesService {
	function invokeDecoded<A>(
		schema: Schema.Codec<A>,
		command: string,
		fallbackMessage: string,
		args: Record<string, unknown>,
	): Effect.Effect<A, CommandError> {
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
		mergeBranch: (repositoryId, branchRef, expectedOid) =>
			invokeDecoded(
				OperationActionResultSchema,
				"merge_branch",
				"Failed to merge branch.",
				{ repositoryId, branchRef, expectedOid },
			),
		inspectRebase: (repositoryId, ontoRef) =>
			invokeDecoded(
				RebasePlanSchema,
				"inspect_rebase",
				"Failed to inspect rebase.",
				{ repositoryId, ontoRef },
			),
		rebaseCurrentBranch: (
			repositoryId,
			ontoRef,
			expectedHeadOid,
			expectedOntoOid,
			expectedUpstreamCommitCount,
		) =>
			invokeDecoded(
				OperationActionResultSchema,
				"rebase_current_branch",
				"Failed to rebase branch.",
				{
					repositoryId,
					ontoRef,
					expectedHeadOid,
					expectedOntoOid,
					expectedUpstreamCommitCount,
				},
			),
		cherryPickCommit: (repositoryId, commit) =>
			invokeDecoded(
				OperationActionResultSchema,
				"cherry_pick_commit",
				"Failed to cherry-pick commit.",
				{ repositoryId, commit },
			),
	};
}

export class HistoryChangesIpc extends Context.Service<
	HistoryChangesIpc,
	HistoryChangesService
>()("canopy/history/HistoryChangesIpc") {
	static readonly layerTauri = Layer.succeed(
		HistoryChangesIpc,
		HistoryChangesIpc.of(
			makeHistoryChangesService({
				invoke: (command, args) => tauriInvoke(command, args),
			}),
		),
	);
}
