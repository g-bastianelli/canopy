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
			expectedHeadRef: Schema.String,
			expectedHeadOid: Schema.String,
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
				readonly expectedHeadRef: string;
				readonly expectedHeadOid: string;
			}) =>
				ipc.mergeBranch(
					args.repositoryId,
					args.branchRef,
					args.expectedOid,
					args.expectedHeadRef,
					args.expectedHeadOid,
				);
		}),
	);
}

export class InspectRebase extends Command.Service<InspectRebase>()(
	"history/InspectRebase",
	{
		args: {
			repositoryId: Schema.String,
			ontoRef: Schema.String,
			expectedOntoOid: Schema.String,
			expectedHeadRef: Schema.String,
			expectedHeadOid: Schema.String,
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
				readonly expectedOntoOid: string;
				readonly expectedHeadRef: string;
				readonly expectedHeadOid: string;
			}) =>
				ipc.inspectRebase(
					args.repositoryId,
					args.ontoRef,
					args.expectedOntoOid,
					args.expectedHeadRef,
					args.expectedHeadOid,
				);
		}),
	);
}

export class RebaseCurrentBranch extends Command.Service<RebaseCurrentBranch>()(
	"history/RebaseCurrentBranch",
	{
		args: {
			repositoryId: Schema.String,
			ontoRef: Schema.String,
			expectedBranchRef: Schema.String,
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
				readonly expectedBranchRef: string;
				readonly expectedHeadOid: string;
				readonly expectedOntoOid: string;
				readonly expectedUpstreamCommitCount: number;
			}) =>
				ipc.rebaseCurrentBranch(
					args.repositoryId,
					args.ontoRef,
					args.expectedBranchRef,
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
			expectedHeadRef: Schema.NullOr(Schema.String),
			expectedHeadOid: Schema.String,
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
				readonly expectedHeadRef: string | null;
				readonly expectedHeadOid: string;
			}) =>
				ipc.cherryPickCommit(
					args.repositoryId,
					args.commit,
					args.expectedHeadRef,
					args.expectedHeadOid,
				);
		}),
	);
}

export const historyChangeCommandLayers = Layer.mergeAll(
	MergeBranch.layer,
	InspectRebase.layer,
	RebaseCurrentBranch.layer,
	CherryPickCommit.layer,
).pipe(Layer.provideMerge(HistoryChangesIpc.layerTauri));
