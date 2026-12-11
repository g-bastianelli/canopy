import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";

const PushRejectedDialogMessage = UiSchema.TaggedEnum({
	ClickedPull: {},
	ClickedStartForceWithLease: {},
	ClickedConfirmForceWithLease: {},
	ClickedCancel: {},
});

export const PushRejectedDialogEvents = UiSchema.TaggedEnum({
	RequestedPull: {
		branchIdentity: Schema.String,
		upstreamIdentity: Schema.NullOr(Schema.String),
		remoteIdentity: Schema.String,
		dstRefIdentity: Schema.String,
		setUpstream: Schema.Boolean,
	},
	ConfirmedForceWithLease: {
		branchIdentity: Schema.String,
		expectedLocalOid: Schema.String,
		remoteIdentity: Schema.String,
		expectedPushEndpointIdentity: Schema.String,
		dstRefIdentity: Schema.String,
		expectedRemoteOid: Schema.String,
		setUpstream: Schema.Boolean,
	},
	Closed: {},
});
export type PushRejectedDialogEvents = typeof PushRejectedDialogEvents.Type;

function pluralCommits(count: number): string {
	return count === 1 ? "1 commit" : `${count} commits`;
}

/**
 * Two-step modal shown after a rejected branch push when fetching the remote
 * reveals remote commits that the local branch lacks (AC-045, AC-084, AC-071, D8).
 * Offers Pull, and when both sides have unique commits also offers "Force push
 * with lease" behind an explicit confirmation naming the branch and remote.
 */
export const PushRejectedDialog = Html.component({
	name: "PushRejectedDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		branch: Schema.String,
		branchIdentity: Schema.String,
		expectedLocalOid: Schema.String,
		remote: Schema.String,
		remoteIdentity: Schema.String,
		expectedPushEndpointIdentity: Schema.String,
		upstream: Schema.String,
		upstreamIdentity: Schema.NullOr(Schema.String),
		dstRefIdentity: Schema.String,
		expectedRemoteOid: Schema.String,
		ahead: Schema.Finite,
		behind: Schema.Finite,
		canPull: Schema.Boolean,
		canForceWithLease: Schema.Boolean,
		setUpstream: Schema.Boolean,
		output: Schema.String,
		command: Schema.NullOr(Schema.String),
		pending: Schema.Boolean,
	}),
	model: Schema.Struct({
		confirmingForce: Schema.Boolean,
	}),
	message: PushRejectedDialogMessage,
	events: PushRejectedDialogEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: () => ({ confirmingForce: false }),
	update: {
		ClickedPull: ($) => {
			if (
				$.props.pending ||
				!$.props.canPull ||
				readOperationGate($.reads.operations, $.props.repositoryId).busy
			) {
				return $.model;
			}
			return $.emit(
				PushRejectedDialogEvents.RequestedPull({
					branchIdentity: $.props.branchIdentity,
					upstreamIdentity: $.props.upstreamIdentity,
					remoteIdentity: $.props.remoteIdentity,
					dstRefIdentity: $.props.dstRefIdentity,
					setUpstream: $.props.setUpstream,
				}),
			);
		},
		ClickedStartForceWithLease: ($) => {
			if (
				$.props.pending ||
				!$.props.canForceWithLease ||
				readOperationGate($.reads.operations, $.props.repositoryId).busy
			) {
				return $.model;
			}
			return $.evolve({ confirmingForce: true });
		},
		ClickedConfirmForceWithLease: ($) => {
			if (
				$.props.pending ||
				!$.props.canForceWithLease ||
				!$.model.confirmingForce ||
				readOperationGate($.reads.operations, $.props.repositoryId).busy
			) {
				return $.model;
			}
			return $.emit(
				PushRejectedDialogEvents.ConfirmedForceWithLease({
					branchIdentity: $.props.branchIdentity,
					expectedLocalOid: $.props.expectedLocalOid,
					remoteIdentity: $.props.remoteIdentity,
					expectedPushEndpointIdentity: $.props.expectedPushEndpointIdentity,
					dstRefIdentity: $.props.dstRefIdentity,
					expectedRemoteOid: $.props.expectedRemoteOid,
					setUpstream: $.props.setUpstream,
				}),
			);
		},
		ClickedCancel: ($) => $.emit(PushRejectedDialogEvents.Closed()),
	},
	view: (h, model) => {
		const gate = readOperationGate(h.reads.operations, h.props.repositoryId);
		const actionsDisabled = gate.busy || h.props.pending;
		const busyTitle = gate.busy
			? `Unavailable while ${gate.operation ?? "a git operation"} is running`
			: h.props.pending
				? "Unavailable while sync operation is running"
				: undefined;
		const shortOid = h.props.expectedRemoteOid.slice(0, 8);

		if (model.confirmingForce) {
			return h.dialog
				.modal(true)
				.class("branch-dialog", "sync-dialog")
				.attrs({
					"aria-labelledby": "push-rejected-confirm-title",
					"data-dialog": "push-rejected-force-confirm",
				})
				.on("cancel", PushRejectedDialogMessage.ClickedCancel())
				.children(
					h.div.class("branch-dialog-form").children(
						h.div
							.class("branch-dialog-header")
							.children(
								h.h2
									.attrs({ id: "push-rejected-confirm-title" })
									.class("branch-dialog-title")
									.children(
										`Force push ${h.props.branch} to ${h.props.remote} with lease?`,
									),
							),
						h.div
							.class("branch-dialog-warning")
							.attrs({ role: "alert" })
							.children(
								h.strong.children("Remote history will be replaced"),
								h.p.children(
									`This force-pushes ${h.props.branch} to ${h.props.remote} (${h.props.upstream}), replacing ${pluralCommits(h.props.behind)} on ${h.props.remote} with your ${pluralCommits(h.props.ahead)} using --force-with-lease at ${shortOid}.`,
								),
							),
						h.p
							.class("branch-dialog-copy-muted")
							.children(
								`If ${h.props.remote} received another commit since the fetch, git refuses the push so nothing is lost.`,
							),
						h.div.class("branch-dialog-actions").children(
							h.button
								.attr("type", "button")
								.class("shell-button", "shell-button-ghost")
								.on("click", PushRejectedDialogMessage.ClickedCancel())
								.children("Cancel"),
							h.button
								.attr("type", "button")
								.class(
									"shell-button",
									"shell-button-danger",
									"shell-button-danger-solid",
								)
								.disabled(actionsDisabled)
								.attrs({
									"data-push-rejected-action": "confirm-force",
									...(busyTitle !== undefined ? { title: busyTitle } : {}),
								})
								.on(
									"click",
									PushRejectedDialogMessage.ClickedConfirmForceWithLease(),
								)
								.children("Force push with lease"),
						),
					),
				);
		}

		const aheadText =
			h.props.ahead > 0
				? `, and ${h.props.branch} has ${pluralCommits(h.props.ahead)} that ${h.props.remote} lacks`
				: "";

		return h.dialog
			.modal(true)
			.class("branch-dialog", "sync-dialog")
			.attrs({
				"aria-labelledby": "push-rejected-dialog-title",
				"data-dialog": "push-rejected",
			})
			.on("cancel", PushRejectedDialogMessage.ClickedCancel())
			.children(
				h.div.class("branch-dialog-form").children(
					h.div
						.class("branch-dialog-header")
						.children(
							h.h2
								.attrs({ id: "push-rejected-dialog-title" })
								.class("branch-dialog-title")
								.children(
									`Push of ${h.props.branch} to ${h.props.remote} was rejected`,
								),
						),
					h.p
						.class("branch-dialog-copy")
						.children(
							`Canopy fetched ${h.props.remote}. ${h.props.upstream} has ${pluralCommits(h.props.behind)} that ${h.props.branch} does not contain${aheadText}.`,
						),
					h.p
						.class("branch-dialog-copy-muted")
						.children(
							h.props.canForceWithLease
								? `Pull integrates the remote commits first. Force push with lease overwrites ${h.props.upstream} only if it is still at ${shortOid}.`
								: `Pull integrates the remote commits into ${h.props.branch}.`,
						),
					h.props.command !== null
						? h.p
								.class("command-error-meta")
								.children("Run in terminal: ", h.code.children(h.props.command))
						: "",
					h.props.output.trim().length > 0
						? h.pre.class("command-error-output").children(h.props.output)
						: "",
					h.div.class("branch-dialog-actions").children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", PushRejectedDialogMessage.ClickedCancel())
							.children("Cancel"),
						h.props.canForceWithLease
							? h.button
									.attr("type", "button")
									.class("shell-button", "shell-button-danger")
									.disabled(actionsDisabled)
									.attrs({
										"data-push-rejected-action": "start-force",
										...(busyTitle !== undefined ? { title: busyTitle } : {}),
									})
									.on(
										"click",
										PushRejectedDialogMessage.ClickedStartForceWithLease(),
									)
									.children("Force push with lease")
							: "",
						h.props.canPull
							? h.button
									.attr("type", "button")
									.class("shell-button", "shell-button-primary")
									.disabled(actionsDisabled)
									.attrs({
										"data-push-rejected-action": "pull",
										...(busyTitle !== undefined ? { title: busyTitle } : {}),
									})
									.on("click", PushRejectedDialogMessage.ClickedPull())
									.children("Pull")
							: "",
					),
				),
			);
	},
});
