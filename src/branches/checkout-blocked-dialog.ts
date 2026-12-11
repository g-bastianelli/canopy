import { Schema } from "effect";
import { UiSchema, View } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";
import type { CheckoutTarget } from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import { CheckoutTargetSchema } from "./branches-ipc-schemas";

const CheckoutBlockedDialogMessage = UiSchema.TaggedEnum({
	ClickedStashAndSwitch: {},
	ClickedCancel: {},
});

export const CheckoutBlockedDialogEvents = UiSchema.TaggedEnum({
	ConfirmedStashAndSwitch: {
		target: CheckoutTargetSchema,
	},
	Closed: {},
});
export type CheckoutBlockedDialogEvents =
	typeof CheckoutBlockedDialogEvents.Type;

function assertNeverTarget(value: never): never {
	throw new Error(`Unexpected checkout target: ${JSON.stringify(value)}`);
}

export function formatCheckoutTargetLabel(target: CheckoutTarget): string {
	switch (target.kind) {
		case "local": {
			return target.branch;
		}
		case "remote": {
			return `${target.remote}/${target.branch}`;
		}
		default: {
			return assertNeverTarget(target);
		}
	}
}

function describeStashAndSwitchPlan(target: CheckoutTarget): string {
	switch (target.kind) {
		case "local": {
			return `Stash and switch saves all uncommitted changes (untracked files included) in a new stash, then switches to ${target.branch}.`;
		}
		case "remote": {
			return `Stash and switch saves all uncommitted changes (untracked files included) in a new stash, then creates local branch ${target.branch} tracking ${target.remote}/${target.branch} and switches to it.`;
		}
		default: {
			return assertNeverTarget(target);
		}
	}
}

export const CheckoutBlockedDialog = Html.component({
	name: "CheckoutBlockedDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		target: CheckoutTargetSchema,
		error: CommandErrorSchema,
	}),
	model: Schema.Struct({}),
	message: CheckoutBlockedDialogMessage,
	events: CheckoutBlockedDialogEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: () => ({}),
	update: {
		ClickedStashAndSwitch: ($) => {
			if (readOperationGate($.reads.operations, $.props.repositoryId).busy) {
				return $.model;
			}
			return $.emit(
				CheckoutBlockedDialogEvents.ConfirmedStashAndSwitch({
					target: $.props.target,
				}),
			);
		},
		ClickedCancel: ($) => $.emit(CheckoutBlockedDialogEvents.Closed()),
	},
	view: (h) => {
		const gate = readOperationGate(h.reads.operations, h.props.repositoryId);
		const targetLabel = formatCheckoutTargetLabel(h.props.target);
		const rawOutput = h.props.error.output.trim();
		const reasonText =
			rawOutput.length > 0 ? rawOutput : h.props.error.message.trim();
		const rawCommand = h.props.error.command?.trim() ?? "";
		const busyTitle = gate.busy
			? `Unavailable while ${gate.operation ?? "a git operation"} is running`
			: undefined;

		return h.dialog
			.modal(true)
			.class("branch-dialog")
			.attrs({
				"aria-labelledby": "checkout-blocked-dialog-title",
				"data-dialog": "checkout-blocked",
			})
			.on("cancel", CheckoutBlockedDialogMessage.ClickedCancel())
			.children(
				h.div.class("branch-dialog-form").children(
					h.div
						.class("branch-dialog-header")
						.children(
							h.h2
								.attrs({ id: "checkout-blocked-dialog-title" })
								.class("branch-dialog-title")
								.children(`Cannot switch to ${targetLabel}`),
						),
					h.p
						.class("branch-dialog-copy")
						.children(
							`Canopy stayed on the current branch because uncommitted changes would be overwritten by switching to ${targetLabel}.`,
						),
					reasonText.length > 0
						? h.pre.class("command-error-output").children(reasonText)
						: View.text(""),
					rawCommand.length > 0
						? h.p
								.class("command-error-meta")
								.children(
									"Command: ",
									h.code.class("command-error-command").children(rawCommand),
								)
						: View.text(""),
					h.p
						.class("branch-dialog-copy-muted")
						.children(describeStashAndSwitchPlan(h.props.target)),
					h.div.class("branch-dialog-actions").children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", CheckoutBlockedDialogMessage.ClickedCancel())
							.children("Cancel"),
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-primary")
							.disabled(gate.busy)
							.attrs(busyTitle !== undefined ? { title: busyTitle } : {})
							.on("click", CheckoutBlockedDialogMessage.ClickedStashAndSwitch())
							.children("Stash and switch"),
					),
				),
			);
	},
});
