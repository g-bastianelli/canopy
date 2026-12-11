import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";
import { formatOperationNoun } from "./operation-banner";

export const SkippableOperationSchema = Schema.Literals([
	"rebase",
	"cherryPick",
]);

const SkipOperationDialogMessage = UiSchema.TaggedEnum({
	ClickedConfirmSkip: {},
	ClickedCancel: {},
});

export const SkipOperationDialogEvents = UiSchema.TaggedEnum({
	Confirmed: {
		operation: SkippableOperationSchema,
		operationIdentity: Schema.NullOr(Schema.String),
	},
	Closed: {},
});
export type SkipOperationDialogEvents = typeof SkipOperationDialogEvents.Type;

export const SkipOperationDialog = Html.component({
	name: "SkipOperationDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		operation: SkippableOperationSchema,
		operationIdentity: Schema.optionalKey(Schema.NullOr(Schema.String)),
		confirmContinueEmpty: Schema.optionalKey(Schema.Boolean),
		pending: Schema.optionalKey(Schema.Boolean),
	}),
	model: Schema.Struct({}),
	message: SkipOperationDialogMessage,
	events: SkipOperationDialogEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: () => ({}),
	update: {
		ClickedConfirmSkip: ($) => {
			if (
				$.props.pending === true ||
				readOperationGate($.reads.operations, $.props.repositoryId).busy
			) {
				return $.model;
			}
			return $.emit(
				SkipOperationDialogEvents.Confirmed({
					operation: $.props.operation,
					operationIdentity: $.props.operationIdentity ?? null,
				}),
			);
		},
		ClickedCancel: ($) => $.emit(SkipOperationDialogEvents.Closed()),
	},
	view: (h) => {
		const gate = readOperationGate(h.reads.operations, h.props.repositoryId);
		const pending = h.props.pending === true;
		const continueEmpty = h.props.confirmContinueEmpty === true;
		const disabled = gate.busy || pending;
		const noun = formatOperationNoun(h.props.operation);
		const busyTitle = gate.busy
			? `Unavailable while ${gate.operation ?? "a git operation"} is running`
			: undefined;
		const title = continueEmpty
			? "Continue with empty commit?"
			: "Skip current commit?";
		const copy = continueEmpty
			? `Continuing this ${noun} with no changes to commit drops the current commit and continues with the remaining commits.`
			: `Dropping this commit removes it from the ${noun} and continues with the remaining commits.`;
		const warningBody = continueEmpty
			? `Continuing an empty ${noun} resolution discards this commit from branch history and cannot be undone.`
			: "Skipping discards the empty commit from this sequence and cannot be undone.";
		const confirmLabel = continueEmpty
			? pending
				? "Continuing\u2026"
				: "Drop commit and continue"
			: pending
				? "Skipping\u2026"
				: "Skip commit";

		return h.dialog
			.modal(true)
			.class("branch-dialog")
			.attrs({
				"aria-labelledby": "skip-operation-dialog-title",
				"data-dialog": continueEmpty
					? "continue-empty-operation"
					: "skip-operation",
			})
			.on("cancel", SkipOperationDialogMessage.ClickedCancel())
			.children(
				h.div.class("branch-dialog-form").children(
					h.div
						.class("branch-dialog-header")
						.children(
							h.h2
								.attrs({ id: "skip-operation-dialog-title" })
								.class("branch-dialog-title")
								.children(title),
						),
					h.p.class("branch-dialog-copy").children(copy),
					h.div
						.class("branch-dialog-warning")
						.attrs({ role: "alert" })
						.children(
							h.strong.children("The current commit will be dropped"),
							h.p.children(warningBody),
						),
					h.div.class("branch-dialog-actions").children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", SkipOperationDialogMessage.ClickedCancel())
							.children("Cancel"),
						h.button
							.attr("type", "button")
							.class(
								"shell-button",
								"shell-button-danger",
								"shell-button-danger-solid",
							)
							.disabled(disabled)
							.attrs(busyTitle !== undefined ? { title: busyTitle } : {})
							.on("click", SkipOperationDialogMessage.ClickedConfirmSkip())
							.children(confirmLabel),
					),
				),
			);
	},
});
