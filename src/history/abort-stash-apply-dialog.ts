import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";

const AbortStashApplyDialogMessage = UiSchema.TaggedEnum({
	ClickedConfirmAbort: {},
	ClickedCancel: {},
});

export const AbortStashApplyDialogEvents = UiSchema.TaggedEnum({
	Confirmed: { stashHash: Schema.String },
	Closed: {},
});
export type AbortStashApplyDialogEvents =
	typeof AbortStashApplyDialogEvents.Type;

/** Confirmation before aborting a conflicted stash apply (AC-082, D21). */
export const AbortStashApplyDialog = Html.component({
	name: "AbortStashApplyDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		stashHash: Schema.String,
		stashMessage: Schema.String,
		pending: Schema.optionalKey(Schema.Boolean),
	}),
	model: Schema.Struct({}),
	message: AbortStashApplyDialogMessage,
	events: AbortStashApplyDialogEvents,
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
				AbortStashApplyDialogEvents.Confirmed({
					stashHash: $.props.stashHash,
				}),
			);
		},
		ClickedCancel: ($) => $.emit(AbortStashApplyDialogEvents.Closed()),
	},
	view: (h) => {
		const gate = readOperationGate(h.reads.operations, h.props.repositoryId);
		const pending = h.props.pending === true;
		const busyTitle = gate.busy
			? `Unavailable while ${gate.operation ?? "a git operation"} is running`
			: undefined;

		return h.dialog
			.modal(true)
			.class("branch-dialog")
			.attrs({
				"aria-labelledby": "abort-stash-apply-dialog-title",
				"data-dialog": "abort-stash-apply",
			})
			.on("cancel", AbortStashApplyDialogMessage.ClickedCancel())
			.children(
				h.div.class("branch-dialog-form").children(
					h.div
						.class("branch-dialog-header")
						.children(
							h.h2
								.attrs({ id: "abort-stash-apply-dialog-title" })
								.class("branch-dialog-title")
								.children("Abort stash apply?"),
						),
					h.p
						.class("branch-dialog-copy")
						.children(
							`Every file the stash \u201C${h.props.stashMessage}\u201D touched returns to the current commit. Other files are left unchanged and the stash is kept.`,
						),
					h.div
						.class("branch-dialog-warning")
						.attrs({ role: "alert" })
						.children(
							h.strong.children(
								"Conflict resolutions in progress will be lost",
							),
							h.p.children(
								"Changes made to the files of this stash since it was applied, resolved or not, will be discarded.",
							),
						),
					h.div.class("branch-dialog-actions").children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", AbortStashApplyDialogMessage.ClickedCancel())
							.children("Cancel"),
						h.button
							.attr("type", "button")
							.class(
								"shell-button",
								"shell-button-danger",
								"shell-button-danger-solid",
							)
							.disabled(gate.busy || pending)
							.attrs(busyTitle !== undefined ? { title: busyTitle } : {})
							.on("click", AbortStashApplyDialogMessage.ClickedConfirmAbort())
							.children(pending ? "Aborting\u2026" : "Abort stash apply"),
					),
				),
			);
	},
});
