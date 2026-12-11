import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { CommandErrorSchema } from "../ipc/command-error";

export const stashContextMenuRowOpenerRef = Html.ref(
	"StashContextMenuRowOpener",
	"div",
);

export const DropStashDialogState = Schema.Struct({
	stashHash: Schema.String,
	stashSelector: Schema.NullOr(Schema.String),
	stashMessage: Schema.String,
});
export type DropStashDialogState = typeof DropStashDialogState.Type;

export const StashContextMenuOpener = UiSchema.TaggedEnum({
	WorkingCopy: {},
	Stash: { rowId: Schema.String },
});
export type StashContextMenuOpener = typeof StashContextMenuOpener.Type;

export const StashErrorSchema = Schema.Struct({
	action: Schema.String,
	error: CommandErrorSchema,
});
