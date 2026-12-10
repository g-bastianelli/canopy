import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { LocalBranchDeletePlanSchema } from "../branches";
import { CommandErrorSchema } from "../ipc/command-error";

export const BranchDialogState = UiSchema.TaggedEnum({
	CreateBranch: {
		commitHash: Schema.String,
		commitSubject: Schema.String,
		initialName: Schema.String,
		initialError: Schema.NullOr(Schema.String),
	},
	DeleteBranch: {
		branchName: Schema.String,
		initialPlan: Schema.NullOr(LocalBranchDeletePlanSchema),
		confirmationChanged: Schema.Boolean,
	},
});
export type BranchDialogState = typeof BranchDialogState.Type;

export const BranchErrorSchema = Schema.Struct({
	action: Schema.String,
	error: CommandErrorSchema,
});
