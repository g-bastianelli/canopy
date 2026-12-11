import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";
import { PushRemoteOptionSchema } from "./sync-ipc-schemas";

const PushRemoteDialogMessage = UiSchema.TaggedEnum({
	SelectedRemote: { remoteIdentity: Schema.String },
	ClickedConfirm: {},
	ClickedCancel: {},
});

export const PushRemoteDialogEvents = UiSchema.TaggedEnum({
	ConfirmedRemote: {
		remoteIdentity: Schema.String,
		branchIdentity: Schema.String,
	},
	Closed: {},
});
export type PushRemoteDialogEvents = typeof PushRemoteDialogEvents.Type;

/**
 * Modal remote picker opened when pushing a branch without an upstream in a
 * repository with several remotes (AC-074, AC-071, D17). Preselects `origin`
 * when it exists.
 */
export const PushRemoteDialog = Html.component({
	name: "PushRemoteDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		branch: Schema.String,
		branchIdentity: Schema.String,
		remotes: Schema.Array(PushRemoteOptionSchema),
		defaultRemoteIdentity: Schema.String,
		pending: Schema.Boolean,
	}),
	model: Schema.Struct({
		selectedRemoteIdentity: Schema.String,
	}),
	message: PushRemoteDialogMessage,
	events: PushRemoteDialogEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: ($) => $.set({ selectedRemoteIdentity: $.props.defaultRemoteIdentity }),
	update: {
		SelectedRemote: ($, { remoteIdentity }) =>
			$.evolve({ selectedRemoteIdentity: remoteIdentity }),
		ClickedConfirm: ($) => {
			if (
				$.props.pending ||
				readOperationGate($.reads.operations, $.props.repositoryId).busy
			) {
				return $.model;
			}
			const hasSelection = $.props.remotes.some(
				(remote) => remote.identity === $.model.selectedRemoteIdentity,
			);
			if (!hasSelection) {
				return $.model;
			}
			return $.emit(
				PushRemoteDialogEvents.ConfirmedRemote({
					remoteIdentity: $.model.selectedRemoteIdentity,
					branchIdentity: $.props.branchIdentity,
				}),
			);
		},
		ClickedCancel: ($) => $.emit(PushRemoteDialogEvents.Closed()),
	},
	view: (h, model) => {
		const gate = readOperationGate(h.reads.operations, h.props.repositoryId);
		const actionsDisabled = gate.busy || h.props.pending;
		const hasSelection = h.props.remotes.some(
			(remote) => remote.identity === model.selectedRemoteIdentity,
		);
		const busyTitle = gate.busy
			? `Unavailable while ${gate.operation ?? "a git operation"} is running`
			: h.props.pending
				? "Unavailable while push is running"
				: undefined;

		return h.dialog
			.modal(true)
			.class("branch-dialog", "sync-dialog")
			.attrs({
				"aria-labelledby": "push-remote-dialog-title",
				"data-dialog": "push-remote",
			})
			.on("cancel", PushRemoteDialogMessage.ClickedCancel())
			.children(
				h.div.class("branch-dialog-form").children(
					h.div
						.class("branch-dialog-header")
						.children(
							h.h2
								.attrs({ id: "push-remote-dialog-title" })
								.class("branch-dialog-title")
								.children(`Choose a remote for ${h.props.branch}`),
						),
					h.p
						.class("branch-dialog-copy")
						.children(
							`${h.props.branch} has no upstream branch yet. Select which remote to push to and track.`,
						),
					h.fieldset.class("sync-remote-fieldset").children(
						h.legend.class("branch-dialog-label").children("Remote"),
						...h.props.remotes.map((remote) => {
							const selected = remote.identity === model.selectedRemoteIdentity;
							return h.label
								.key(remote.identity)
								.class(
									"sync-remote-option",
									...(selected ? ["sync-remote-option-selected"] : []),
								)
								.children(
									h.input
										.attrs({
											type: "radio",
											name: "push-remote",
											value: remote.identity,
										})
										.checked(selected)
										.disabled(actionsDisabled)
										.on(
											"change",
											PushRemoteDialogMessage.SelectedRemote({
												remoteIdentity: remote.identity,
											}),
										),
									h.span.class("sync-remote-name").children(remote.name),
									remote.name === "origin"
										? h.span.class("sync-remote-default").children("default")
										: "",
								);
						}),
					),
					h.div.class("branch-dialog-actions").children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", PushRemoteDialogMessage.ClickedCancel())
							.children("Cancel"),
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-primary")
							.disabled(actionsDisabled || !hasSelection)
							.attrs({
								"data-push-remote-confirm": "true",
								...(busyTitle !== undefined ? { title: busyTitle } : {}),
							})
							.on("click", PushRemoteDialogMessage.ClickedConfirm())
							.children("Push and set upstream"),
					),
				),
			);
	},
});
