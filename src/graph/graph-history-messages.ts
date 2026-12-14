import { Schema } from "effect";
import {
	InteractiveRebaseEntrySchema,
	InteractiveRebasePlanSchema,
	OperationActionResultSchema,
	RebasePlanSchema,
} from "../history";
import { CommandErrorSchema } from "../ipc/command-error";

export const historyViewModelFields = {
	rebaseDialog: Schema.NullOr(RebasePlanSchema),
	rebaseDialogRevision: Schema.Finite,
	interactiveRebaseDialog: Schema.NullOr(InteractiveRebasePlanSchema),
	interactiveRebaseDialogRevision: Schema.Finite,
	interactiveRebaseInspectGeneration: Schema.Finite,
	interactiveRebaseSubmitting: Schema.Boolean,
	interactiveRebaseError: Schema.NullOr(CommandErrorSchema),
} as const;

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
	RequestedInteractiveRebase: {
		baseCommit: Schema.String,
		baseLabel: Schema.String,
		expectedHeadRef: Schema.String,
		expectedHeadOid: Schema.String,
	},
	SucceededInspectInteractiveRebase: {
		plan: InteractiveRebasePlanSchema,
		generation: Schema.Finite,
	},
	FailedInspectInteractiveRebase: {
		actionLabel: Schema.String,
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	ConfirmedInteractiveRebase: {
		baseOid: Schema.String,
		expectedBranchRef: Schema.String,
		expectedHeadOid: Schema.String,
		expectedUpstreamCommitCount: Schema.Finite,
		entries: Schema.Array(InteractiveRebaseEntrySchema),
	},
	SucceededStartInteractiveRebase: { result: OperationActionResultSchema },
	FailedStartInteractiveRebase: { error: CommandErrorSchema },
	DismissedInteractiveRebaseError: {},
	ClosedInteractiveRebaseDialog: {},
	RequestedCherryPick: {
		commitHash: Schema.String,
		expectedHeadRef: Schema.NullOr(Schema.String),
		expectedHeadOid: Schema.String,
	},
} as const;
