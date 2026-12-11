import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { CommandErrorSchema } from "../ipc/command-error";
import { RemoteBranchDeletePlanSchema } from "./branches-ipc-schemas";

const DeleteRemoteDialogPhase = Schema.Literals(["loading", "ready", "error"]);

export const DeleteRemoteBranchDialogModel = Schema.Struct({
	phase: DeleteRemoteDialogPhase,
	plan: Schema.NullOr(RemoteBranchDeletePlanSchema),
	error: Schema.NullOr(CommandErrorSchema),
});
export type DeleteRemoteBranchDialogModel =
	typeof DeleteRemoteBranchDialogModel.Type;

export const DeleteRemoteBranchDialogMessage = UiSchema.TaggedEnum({
	SucceededInspect: { plan: RemoteBranchDeletePlanSchema },
	FailedInspect: { error: CommandErrorSchema },
	ClickedConfirmDelete: {},
	ClickedCancel: {},
});
export type DeleteRemoteBranchDialogMessage =
	typeof DeleteRemoteBranchDialogMessage.Type;
