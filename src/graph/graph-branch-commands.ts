import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/ui";
import { BranchesIpc, WorktreeDeleteOfferSchema } from "../branches";
import type { WorktreeDeleteOffer } from "../ipc/bindings";
import { GraphViewMessage } from "./graph-view-model";

export class CreateBranch extends Command.Service<CreateBranch>()(
	"graph/CreateBranch",
	{
		args: {
			repositoryId: Schema.String,
			branchName: Schema.String,
			commitHash: Schema.String,
			commitSubject: Schema.String,
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* BranchesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly branchName: string;
				readonly commitHash: string;
				readonly commitSubject: string;
			}) =>
				ipc
					.createBranch(args.repositoryId, args.branchName, args.commitHash)
					.pipe(
						Effect.match({
							onSuccess: (result) =>
								GraphViewMessage.SucceededCreateBranch({
									result,
									commitHash: args.commitHash,
									commitSubject: args.commitSubject,
								}),
							onFailure: (error) =>
								GraphViewMessage.FailedCreateBranch({ error }),
						}),
					);
		}),
	);
}

export class DeleteLocalBranch extends Command.Service<DeleteLocalBranch>()(
	"graph/DeleteLocalBranch",
	{
		args: {
			repositoryId: Schema.String,
			branchName: Schema.String,
			expectedTipHash: Schema.String,
			expectedUnreachableCommitCount: Schema.Finite,
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* BranchesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly branchName: string;
				readonly expectedTipHash: string;
				readonly expectedUnreachableCommitCount: number;
			}) =>
				ipc
					.deleteLocalBranch(
						args.repositoryId,
						args.branchName,
						args.expectedTipHash,
						args.expectedUnreachableCommitCount,
					)
					.pipe(
						Effect.match({
							onSuccess: (result) =>
								GraphViewMessage.SucceededDeleteBranch({ result }),
							onFailure: (error) =>
								GraphViewMessage.FailedDeleteBranch({ error }),
						}),
					);
		}),
	);
}

export class DeleteWorktreeAndBranch extends Command.Service<DeleteWorktreeAndBranch>()(
	"graph/DeleteWorktreeAndBranch",
	{
		args: {
			repositoryId: Schema.String,
			branchName: Schema.String,
			offer: WorktreeDeleteOfferSchema,
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* BranchesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly branchName: string;
				readonly offer: WorktreeDeleteOffer;
			}) =>
				ipc
					.deleteWorktreeAndBranch(
						args.repositoryId,
						args.branchName,
						args.offer,
					)
					.pipe(
						Effect.match({
							onSuccess: (result) =>
								GraphViewMessage.SucceededDeleteWorktree({ result }),
							onFailure: (error) =>
								GraphViewMessage.FailedDeleteWorktree({ error }),
						}),
					);
		}),
	);
}

export class DeleteRemoteBranch extends Command.Service<DeleteRemoteBranch>()(
	"graph/DeleteRemoteBranch",
	{
		args: {
			repositoryId: Schema.String,
			remote: Schema.String,
			branch: Schema.String,
			expectedRemoteBranch: Schema.String,
			expectedTipHash: Schema.String,
			expectedUnreachableCommitCount: Schema.Finite,
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* BranchesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly remote: string;
				readonly branch: string;
				readonly expectedRemoteBranch: string;
				readonly expectedTipHash: string;
				readonly expectedUnreachableCommitCount: number;
			}) =>
				ipc
					.deleteRemoteBranch(
						args.repositoryId,
						args.remote,
						args.branch,
						args.expectedRemoteBranch,
						args.expectedTipHash,
						args.expectedUnreachableCommitCount,
					)
					.pipe(
						Effect.match({
							onSuccess: (result) =>
								GraphViewMessage.SucceededDeleteRemoteBranch({ result }),
							onFailure: (error) =>
								GraphViewMessage.FailedDeleteRemoteBranch({ error }),
						}),
					);
		}),
	);
}

export const graphBranchCommandLayers = Layer.mergeAll(
	CreateBranch.layer,
	DeleteLocalBranch.layer,
	DeleteWorktreeAndBranch.layer,
	DeleteRemoteBranch.layer,
).pipe(Layer.provideMerge(BranchesIpc.layerTauri));
