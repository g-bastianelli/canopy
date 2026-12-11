import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";

const DropStashDialogMessage = UiSchema.TaggedEnum({
	ClickedConfirmDrop: {},
	ClickedCancel: {},
});

export const DropStashDialogEvents = UiSchema.TaggedEnum({
	Confirmed: {
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.String,
	},
	Closed: {},
});
export type DropStashDialogEvents = typeof DropStashDialogEvents.Type;

export const DropStashDialog = Html.component({
	name: "DropStashDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.String,
	}),
	model: Schema.Struct({}),
	message: DropStashDialogMessage,
	events: DropStashDialogEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: () => ({}),
	update: {
		ClickedConfirmDrop: ($) => {
			if (readOperationGate($.reads.operations, $.props.repositoryId).busy) {
				return $.model;
			}
			return $.emit(
				DropStashDialogEvents.Confirmed({
					stashHash: $.props.stashHash,
					stashSelector: $.props.stashSelector,
					stashMessage: $.props.stashMessage,
				}),
			);
		},
		ClickedCancel: ($) => $.emit(DropStashDialogEvents.Closed()),
	},
	view: (h) => {
		const gate = readOperationGate(h.reads.operations, h.props.repositoryId);
		const shortHash = h.props.stashHash.slice(0, 7);
		const busyTitle = gate.busy
			? `Unavailable while ${gate.operation ?? "a git operation"} is running`
			: undefined;

		return h.dialog
			.modal(true)
			.class("branch-dialog")
			.attrs({
				"aria-labelledby": "drop-stash-dialog-title",
				"data-dialog": "drop-stash",
			})
			.on("cancel", DropStashDialogMessage.ClickedCancel())
			.children(
				h.div.class("branch-dialog-form").children(
					h.div
						.class("branch-dialog-header")
						.children(
							h.h2
								.attrs({ id: "drop-stash-dialog-title" })
								.class("branch-dialog-title")
								.children("Drop stash?"),
						),
					h.p
						.class("branch-dialog-copy")
						.children(
							"Drop ",
							h.strong
								.class("stash-dialog-name")
								.children(h.props.stashMessage),
							" (",
							h.code.class("branch-dialog-sha").children(shortHash),
							")?",
						),
					h.p
						.class("branch-dialog-copy-muted")
						.children(
							"This permanently deletes the stash entry and its saved changes. This cannot be undone.",
						),
					h.div.class("branch-dialog-actions").children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", DropStashDialogMessage.ClickedCancel())
							.children("Cancel"),
						h.button
							.attr("type", "button")
							.class(
								"shell-button",
								"shell-button-danger",
								"shell-button-danger-solid",
							)
							.disabled(gate.busy)
							.attrs(busyTitle !== undefined ? { title: busyTitle } : {})
							.on("click", DropStashDialogMessage.ClickedConfirmDrop())
							.children("Drop stash"),
					),
				),
			);
	},
});
