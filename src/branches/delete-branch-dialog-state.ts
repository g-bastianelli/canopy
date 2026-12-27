import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { CommandErrorSchema } from "../ipc/command-error";
import { LocalBranchDeletePlanSchema } from "./branches-ipc-schemas";

const DeleteDialogPhase = Schema.Literals(["loading", "ready", "error"]);

export const DeleteBranchDialogModel = Schema.Struct({
	phase: DeleteDialogPhase,
	plan: Schema.NullOr(LocalBranchDeletePlanSchema),
	error: Schema.NullOr(CommandErrorSchema),
});
export type DeleteBranchDialogModel = typeof DeleteBranchDialogModel.Type;

export const DeleteBranchDialogMessage = UiSchema.TaggedEnum({
	SucceededInspect: { plan: LocalBranchDeletePlanSchema },
	FailedInspect: { error: CommandErrorSchema },
	ClickedConfirmDelete: {},
	ClickedOpenInParadev: {},
	ClickedDeleteWorktree: {},
	ClickedCancel: {},
});
export type DeleteBranchDialogMessage = typeof DeleteBranchDialogMessage.Type;
