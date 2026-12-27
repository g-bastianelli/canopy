import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	BranchNameValidation,
	CheckoutBranchResult,
	CheckoutTarget,
	CommandError,
	CreateBranchResult,
	DeleteLocalBranchResult,
	DeleteRemoteBranchResult,
	DeleteWorktreeAndBranchResult,
	LocalBranchDeletePlan,
	RemoteBranchDeletePlan,
	RepositoryId,
	StashAndSwitchResult,
	WorktreeDeleteOffer,
} from "../ipc/bindings";
import { toCommandError } from "../ipc/command-error";
import {
	BranchNameValidationSchema,
	CheckoutBranchResultSchema,
	CreateBranchResultSchema,
	DeleteLocalBranchResultSchema,
	DeleteRemoteBranchResultSchema,
	DeleteWorktreeAndBranchResultSchema,
	LocalBranchDeletePlanSchema,
	RemoteBranchDeletePlanSchema,
	StashAndSwitchResultSchema,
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
	readonly deleteWorktreeAndBranch: (
		repositoryId: RepositoryId,
		branchName: string,
		expected: WorktreeDeleteOffer,
	) => Effect.Effect<DeleteWorktreeAndBranchResult, CommandError>;
	readonly inspectRemoteBranchDelete: (
		repositoryId: RepositoryId,
		remote: string,
		branch: string,
	) => Effect.Effect<RemoteBranchDeletePlan, CommandError>;
	readonly deleteRemoteBranch: (
		repositoryId: RepositoryId,
		remote: string,
		branch: string,
		expectedRemoteBranch: string,
		expectedTipHash: string,
		expectedUnreachableCommitCount: number,
	) => Effect.Effect<DeleteRemoteBranchResult, CommandError>;
	readonly checkoutBranch: (
		repositoryId: RepositoryId,
		target: CheckoutTarget,
	) => Effect.Effect<CheckoutBranchResult, CommandError>;
	readonly stashAndSwitch: (
		repositoryId: RepositoryId,
		target: CheckoutTarget,
	) => Effect.Effect<StashAndSwitchResult, CommandError>;
}

function assertNeverTarget(value: never): never {
	throw new Error(`Unexpected checkout target: ${JSON.stringify(value)}`);
}

function formatTargetLabel(target: CheckoutTarget): string {
	switch (target.kind) {
		case "local": {
			return target.branch;
		}
		case "remote": {
			return `${target.remote}/${target.branch}`;
		}
		default: {
			return assertNeverTarget(target);
		}
	}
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
		deleteWorktreeAndBranch: (repositoryId, branchName, expected) =>
			invokeAndDecode(
				"delete_worktree_and_branch",
				DeleteWorktreeAndBranchResultSchema,
				`Could not delete the worktree and branch \`${branchName}\`.`,
				{ repositoryId, branchName, expected },
			),
		inspectRemoteBranchDelete: (repositoryId, remote, branch) =>
			invokeAndDecode(
				"inspect_remote_branch_delete",
				RemoteBranchDeletePlanSchema,
				`Could not inspect remote branch \`${remote}/${branch}\` before deletion.`,
				{ repositoryId, remote, branch },
			),
		deleteRemoteBranch: (
			repositoryId,
			remote,
			branch,
			expectedRemoteBranch,
			expectedTipHash,
			expectedUnreachableCommitCount,
		) =>
			invokeAndDecode(
				"delete_remote_branch",
				DeleteRemoteBranchResultSchema,
				`Could not delete remote branch \`${remote}/${branch}\`.`,
				{
					repositoryId,
					remote,
					branch,
					expectedRemoteBranch,
					expectedTipHash,
					expectedUnreachableCommitCount,
				},
			),
		checkoutBranch: (repositoryId, target) =>
			invokeAndDecode(
				"checkout_branch",
				CheckoutBranchResultSchema,
				`Could not switch to branch \`${formatTargetLabel(target)}\`.`,
				{ repositoryId, target },
			),
		stashAndSwitch: (repositoryId, target) =>
			invokeAndDecode(
				"stash_and_switch",
				StashAndSwitchResultSchema,
				`Could not stash and switch to branch \`${formatTargetLabel(target)}\`.`,
				{ repositoryId, target },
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
