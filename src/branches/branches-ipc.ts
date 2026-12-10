import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	BranchNameValidation,
	CommandError,
	CreateBranchResult,
	DeleteLocalBranchResult,
	LocalBranchDeletePlan,
	RepositoryId,
} from "../ipc/bindings";
import { toCommandError } from "../ipc/command-error";
import {
	BranchNameValidationSchema,
	CreateBranchResultSchema,
	DeleteLocalBranchResultSchema,
	LocalBranchDeletePlanSchema,
} from "./branches-ipc-schemas";

export interface BranchesTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
}

export interface BranchesService {
	readonly validateNewBranchName: (
		repositoryId: RepositoryId,
		branchName: string,
	) => Effect.Effect<BranchNameValidation, CommandError>;
	readonly createBranch: (
		repositoryId: RepositoryId,
		branchName: string,
		commitHash: string,
	) => Effect.Effect<CreateBranchResult, CommandError>;
	readonly inspectLocalBranchDelete: (
		repositoryId: RepositoryId,
		branchName: string,
	) => Effect.Effect<LocalBranchDeletePlan, CommandError>;
	readonly deleteLocalBranch: (
		repositoryId: RepositoryId,
		branchName: string,
		expectedTipHash: string,
		expectedUnreachableCommitCount: number,
	) => Effect.Effect<DeleteLocalBranchResult, CommandError>;
}

export function makeBranchesService(
	transport: BranchesTransport,
): BranchesService {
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
		validateNewBranchName: (repositoryId, branchName) =>
			invokeAndDecode(
				"validate_new_branch_name",
				BranchNameValidationSchema,
				`Could not validate branch name \`${branchName}\`.`,
				{ repositoryId, branchName },
			),
		createBranch: (repositoryId, branchName, commitHash) =>
			invokeAndDecode(
				"create_branch",
				CreateBranchResultSchema,
				`Could not create branch \`${branchName}\`.`,
				{ repositoryId, branchName, commitHash },
			),
		inspectLocalBranchDelete: (repositoryId, branchName) =>
			invokeAndDecode(
				"inspect_local_branch_delete",
				LocalBranchDeletePlanSchema,
				`Could not inspect branch \`${branchName}\` before deletion.`,
				{ repositoryId, branchName },
			),
		deleteLocalBranch: (
			repositoryId,
			branchName,
			expectedTipHash,
			expectedUnreachableCommitCount,
		) =>
			invokeAndDecode(
				"delete_local_branch",
				DeleteLocalBranchResultSchema,
				`Could not delete branch \`${branchName}\`.`,
				{
					repositoryId,
					branchName,
					expectedTipHash,
					expectedUnreachableCommitCount,
				},
			),
	};
}

export class BranchesIpc extends Context.Service<
	BranchesIpc,
	BranchesService
>()("canopy/branches/BranchesIpc") {
	static readonly layerTauri = Layer.succeed(
		BranchesIpc,
		BranchesIpc.of(
			makeBranchesService({
				invoke: (command, args) => tauriInvoke(command, args),
			}),
		),
	);
}
