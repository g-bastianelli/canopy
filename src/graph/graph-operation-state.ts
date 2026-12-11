import { Schema } from "effect";
import { ActiveRepositoryOperationSchema } from "../history";
import { CommandErrorSchema } from "../ipc/command-error";

export const OperationErrorSchema = Schema.Struct({
	action: Schema.String,
	error: CommandErrorSchema,
});
export type OperationError = typeof OperationErrorSchema.Type;

export const PendingOperationActionSchema = Schema.Literals([
	"continue",
	"skip",
	"abort",
]);
export type PendingOperationAction = typeof PendingOperationActionSchema.Type;

export const AbortOperationDialogState = Schema.Struct({
	operation: ActiveRepositoryOperationSchema,
});
export type AbortOperationDialogState = typeof AbortOperationDialogState.Type;
