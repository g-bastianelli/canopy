import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import {
	ActiveRepositoryOperationSchema,
	SkippableOperationSchema,
} from "../history";
import type { HeadState, RebasePlan, WorkingCopyStatus } from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";

export const OperationErrorSchema = Schema.Struct({
	action: Schema.String,
	error: CommandErrorSchema,
});
export type OperationError = typeof OperationErrorSchema.Type;

export const OperationNoticeSchema = Schema.Struct({
	action: Schema.String,
	message: Schema.String,
});
export type OperationNotice = typeof OperationNoticeSchema.Type;

export const PendingOperationActionSchema = Schema.Literals([
	"continue",
	"skip",
	"abort",
]);
export type PendingOperationAction = typeof PendingOperationActionSchema.Type;

export const OperationDialogState = UiSchema.TaggedEnum({
	Abort: {
		operation: ActiveRepositoryOperationSchema,
		operationIdentity: Schema.NullOr(Schema.String),
	},
	Skip: {
		operation: SkippableOperationSchema,
		operationIdentity: Schema.NullOr(Schema.String),
	},
	ContinueEmptyRebase: {
		operation: Schema.Literal("rebase"),
		operationIdentity: Schema.NullOr(Schema.String),
	},
});
export type OperationDialogState = typeof OperationDialogState.Type;

function retainOperationDialog(
	dialog: OperationDialogState | null,
	workingCopy: WorkingCopyStatus,
): OperationDialogState | null {
	if (
		dialog === null ||
		workingCopy.operation === "none" ||
		dialog.operation !== workingCopy.operation ||
		dialog.operationIdentity !== workingCopy.operationIdentity
	) {
		return null;
	}
	const validForWorkingCopy = OperationDialogState.match(dialog, {
		Abort: () => true,
		Skip: () => workingCopy.canSkipOperation,
		ContinueEmptyRebase: () => workingCopy.canSkipOperation,
	});
	return validForWorkingCopy ? dialog : null;
}

export function retainOperationDialogs(
	model: {
		readonly operationDialog: OperationDialogState | null;
		readonly rebaseDialog: RebasePlan | null;
	},
	head: HeadState,
	workingCopy: WorkingCopyStatus,
) {
	return {
		operationDialog: retainOperationDialog(model.operationDialog, workingCopy),
		rebaseDialog: retainRebaseDialog(model.rebaseDialog, head, workingCopy),
	};
}

function retainRebaseDialog(
	dialog: RebasePlan | null,
	head: HeadState,
	workingCopy: WorkingCopyStatus,
): RebasePlan | null {
	if (
		dialog === null ||
		workingCopy.operation !== "none" ||
		head.kind !== "branch" ||
		head.refName !== dialog.branchRef ||
		head.commit !== dialog.headOid
	) {
		return null;
	}
	return dialog;
}
