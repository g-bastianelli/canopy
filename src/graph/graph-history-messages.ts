import { Schema } from "effect";
import { RebasePlanSchema } from "../history";
import { CommandErrorSchema } from "../ipc/command-error";

export const historyViewMessages = {
	RequestedMerge: {
		branchRef: Schema.String,
		displayName: Schema.String,
		commitHash: Schema.String,
		expectedHeadRef: Schema.String,
		expectedHeadOid: Schema.String,
	},
	RequestedRebase: {
		branchRef: Schema.String,
		displayName: Schema.String,
		commitHash: Schema.String,
		expectedHeadRef: Schema.String,
		expectedHeadOid: Schema.String,
	},
	SucceededInspectRebase: { plan: RebasePlanSchema },
	FailedInspectRebase: {
		actionLabel: Schema.String,
		error: CommandErrorSchema,
	},
	ConfirmedRebase: {
		ontoRef: Schema.String,
		onto: Schema.String,
		expectedBranchRef: Schema.String,
		expectedHeadOid: Schema.String,
		expectedOntoOid: Schema.String,
		expectedUpstreamCommitCount: Schema.Finite,
	},
	ClosedRebaseDialog: {},
	RequestedCherryPick: {
		commitHash: Schema.String,
		expectedHeadRef: Schema.NullOr(Schema.String),
		expectedHeadOid: Schema.String,
	},
} as const;
