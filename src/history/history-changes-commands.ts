import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/ui";
import { CommandErrorSchema } from "../ipc/command-error";
import { HistoryChangesIpc } from "./history-changes-ipc";
import { RebasePlanSchema } from "./history-changes-ipc-schemas";
import { OperationActionResultSchema } from "./operations-ipc-schemas";

export class MergeBranch extends Command.Service<MergeBranch>()(
	"history/MergeBranch",
	{
		args: {
			repositoryId: Schema.String,
			branchRef: Schema.String,
			expectedOid: Schema.String,
		},
		success: OperationActionResultSchema,
		error: CommandErrorSchema,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* HistoryChangesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly branchRef: string;
				readonly expectedOid: string;
			}) =>
				ipc.mergeBranch(args.repositoryId, args.branchRef, args.expectedOid);
		}),
	);
}

export class InspectRebase extends Command.Service<InspectRebase>()(
	"history/InspectRebase",
	{
		args: {
			repositoryId: Schema.String,
			ontoRef: Schema.String,
		},
		success: RebasePlanSchema,
		error: CommandErrorSchema,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* HistoryChangesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly ontoRef: string;
			}) => ipc.inspectRebase(args.repositoryId, args.ontoRef);
		}),
	);
}

export class RebaseCurrentBranch extends Command.Service<RebaseCurrentBranch>()(
	"history/RebaseCurrentBranch",
	{
		args: {
			repositoryId: Schema.String,
			ontoRef: Schema.String,
			expectedHeadOid: Schema.String,
			expectedOntoOid: Schema.String,
			expectedUpstreamCommitCount: Schema.Finite,
		},
		success: OperationActionResultSchema,
		error: CommandErrorSchema,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* HistoryChangesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly ontoRef: string;
				readonly expectedHeadOid: string;
				readonly expectedOntoOid: string;
				readonly expectedUpstreamCommitCount: number;
			}) =>
				ipc.rebaseCurrentBranch(
					args.repositoryId,
					args.ontoRef,
					args.expectedHeadOid,
					args.expectedOntoOid,
					args.expectedUpstreamCommitCount,
				);
		}),
	);
}

export class CherryPickCommit extends Command.Service<CherryPickCommit>()(
	"history/CherryPickCommit",
	{
		args: {
			repositoryId: Schema.String,
			commit: Schema.String,
		},
		success: OperationActionResultSchema,
		error: CommandErrorSchema,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* HistoryChangesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly commit: string;
			}) => ipc.cherryPickCommit(args.repositoryId, args.commit);
		}),
	);
}

export const historyChangeCommandLayers = Layer.mergeAll(
	MergeBranch.layer,
	InspectRebase.layer,
	RebaseCurrentBranch.layer,
	CherryPickCommit.layer,
).pipe(Layer.provideMerge(HistoryChangesIpc.layerTauri));
