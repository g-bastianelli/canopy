import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";
import { PullStrategyChoiceSchema } from "./sync-ipc-schemas";

const PullStrategyDialogMessage = UiSchema.TaggedEnum({
	ClickedRebase: {},
	ClickedMerge: {},
	ClickedCancel: {},
});

export const PullStrategyDialogEvents = UiSchema.TaggedEnum({
	SelectedStrategy: {
		strategy: PullStrategyChoiceSchema,
		branchIdentity: Schema.String,
		upstreamIdentity: Schema.String,
	},
	Closed: {},
});
export type PullStrategyDialogEvents = typeof PullStrategyDialogEvents.Type;

function pluralCommits(count: number): string {
	return count === 1 ? "1 commit" : `${count} commits`;
}

/**
 * Modal strategy prompt opened when `git pull` stops before running because
 * the current branch and its upstream diverged with no pull strategy
 * configured (AC-042, AC-087, AC-071, D8).
 */
export const PullStrategyDialog = Html.component({
	name: "PullStrategyDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		branch: Schema.String,
		branchIdentity: Schema.String,
		upstream: Schema.String,
		upstreamIdentity: Schema.String,
		ahead: Schema.Finite,
		behind: Schema.Finite,
		pending: Schema.Boolean,
	}),
	model: Schema.Struct({}),
	message: PullStrategyDialogMessage,
	events: PullStrategyDialogEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: () => ({}),
	update: {
		ClickedRebase: ($) => {
			if (
				$.props.pending ||
				readOperationGate($.reads.operations, $.props.repositoryId).busy
			) {
				return $.model;
			}
			return $.emit(
				PullStrategyDialogEvents.SelectedStrategy({
					strategy: "rebase",
					branchIdentity: $.props.branchIdentity,
					upstreamIdentity: $.props.upstreamIdentity,
				}),
			);
		},
		ClickedMerge: ($) => {
			if (
				$.props.pending ||
				readOperationGate($.reads.operations, $.props.repositoryId).busy
			) {
				return $.model;
			}
			return $.emit(
				PullStrategyDialogEvents.SelectedStrategy({
					strategy: "merge",
					branchIdentity: $.props.branchIdentity,
					upstreamIdentity: $.props.upstreamIdentity,
				}),
			);
		},
		ClickedCancel: ($) => $.emit(PullStrategyDialogEvents.Closed()),
	},
	view: (h) => {
		const gate = readOperationGate(h.reads.operations, h.props.repositoryId);
		const actionsDisabled = gate.busy || h.props.pending;
		const busyTitle = gate.busy
			? `Unavailable while ${gate.operation ?? "a git operation"} is running`
			: h.props.pending
				? "Unavailable while pull is running"
				: undefined;

		return h.dialog
			.modal(true)
			.class("branch-dialog", "sync-dialog")
			.attrs({
				"aria-labelledby": "pull-strategy-dialog-title",
				"data-dialog": "pull-strategy",
			})
			.on("cancel", PullStrategyDialogMessage.ClickedCancel())
			.children(
				h.div.class("branch-dialog-form").children(
					h.div
						.class("branch-dialog-header")
						.children(
							h.h2
								.attrs({ id: "pull-strategy-dialog-title" })
								.class("branch-dialog-title")
								.children(
									`Choose how to pull ${h.props.upstream} into ${h.props.branch}`,
								),
						),
					h.p
						.class("branch-dialog-copy")
						.children(
							`${h.props.branch} (${pluralCommits(h.props.ahead)} ahead) and ${h.props.upstream} (${pluralCommits(h.props.behind)} ahead) have diverged, and no pull strategy is configured in git. Canopy fetched ${h.props.upstream} and has not run pull yet.`,
						),
					h.p
						.class("branch-dialog-copy-muted")
						.children(
							"Your choice applies to this pull only and will not change repository configuration.",
						),
					h.div.class("branch-dialog-actions").children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", PullStrategyDialogMessage.ClickedCancel())
							.children("Cancel"),
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-secondary")
							.disabled(actionsDisabled)
							.attrs({
								"data-pull-strategy": "merge",
								...(busyTitle !== undefined ? { title: busyTitle } : {}),
							})
							.on("click", PullStrategyDialogMessage.ClickedMerge())
							.children("Pull with merge"),
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-secondary")
							.disabled(actionsDisabled)
							.attrs({
								"data-pull-strategy": "rebase",
								...(busyTitle !== undefined ? { title: busyTitle } : {}),
							})
							.on("click", PullStrategyDialogMessage.ClickedRebase())
							.children("Pull with rebase"),
					),
				),
			);
	},
});
