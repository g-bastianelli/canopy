import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";
import { formatOperationNoun } from "./operation-banner";
import { ActiveRepositoryOperationSchema } from "./operations-ipc-schemas";

const AbortOperationDialogMessage = UiSchema.TaggedEnum({
	ClickedConfirmAbort: {},
	ClickedCancel: {},
});

export const AbortOperationDialogEvents = UiSchema.TaggedEnum({
	Confirmed: {
		operation: ActiveRepositoryOperationSchema,
		operationIdentity: Schema.NullOr(Schema.String),
	},
	Closed: {},
});
export type AbortOperationDialogEvents = typeof AbortOperationDialogEvents.Type;

export const AbortOperationDialog = Html.component({
	name: "AbortOperationDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		operation: ActiveRepositoryOperationSchema,
		operationIdentity: Schema.optionalKey(Schema.NullOr(Schema.String)),
		pending: Schema.optionalKey(Schema.Boolean),
	}),
	model: Schema.Struct({}),
	message: AbortOperationDialogMessage,
	events: AbortOperationDialogEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: () => ({}),
	update: {
		ClickedConfirmAbort: ($) => {
			if (
				$.props.pending === true ||
				readOperationGate($.reads.operations, $.props.repositoryId).busy
			) {
				return $.model;
			}
			return $.emit(
				AbortOperationDialogEvents.Confirmed({
					operation: $.props.operation,
					operationIdentity: $.props.operationIdentity ?? null,
				}),
			);
		},
		ClickedCancel: ($) => $.emit(AbortOperationDialogEvents.Closed()),
	},
	view: (h) => {
		const gate = readOperationGate(h.reads.operations, h.props.repositoryId);
		const pending = h.props.pending === true;
		const disabled = gate.busy || pending;
		const noun = formatOperationNoun(h.props.operation);
		const busyTitle = gate.busy
			? `Unavailable while ${gate.operation ?? "a git operation"} is running`
			: undefined;
		const warningDetail =
			h.props.operation === "rebase"
				? "All conflict resolutions, staged changes, and unstaged edits to tracked files made during this rebase will be discarded."
				: `All conflict resolutions and staged changes made during this ${noun} will be discarded.`;

		return h.dialog
			.modal(true)
			.class("branch-dialog")
			.attrs({
				"aria-labelledby": "abort-operation-dialog-title",
				"data-dialog": "abort-operation",
			})
			.on("cancel", AbortOperationDialogMessage.ClickedCancel())
			.children(
				h.div.class("branch-dialog-form").children(
					h.div
						.class("branch-dialog-header")
						.children(
							h.h2
								.attrs({ id: "abort-operation-dialog-title" })
								.class("branch-dialog-title")
								.children(`Abort ${noun}?`),
						),
					h.p
						.class("branch-dialog-copy")
						.children(
							`Aborting restores the repository to its state before the ${noun} started.`,
						),
					h.div
						.class("branch-dialog-warning")
						.attrs({ role: "alert" })
						.children(
							h.strong.children(
								"Conflict resolutions in progress will be lost",
							),
							h.p.children(warningDetail),
						),
					h.div.class("branch-dialog-actions").children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", AbortOperationDialogMessage.ClickedCancel())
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
							.on("click", AbortOperationDialogMessage.ClickedConfirmAbort())
							.children(pending ? "Aborting\u2026" : `Abort ${noun}`),
					),
				),
			);
	},
});
