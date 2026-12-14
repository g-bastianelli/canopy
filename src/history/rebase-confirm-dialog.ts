import { Schema } from "effect";
import { UiSchema, View } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";
import { RebasePlanSchema } from "./history-changes-ipc-schemas";

const RebaseConfirmDialogMessage = UiSchema.TaggedEnum({
	ClickedConfirm: {},
	ClickedCancel: {},
});

export const RebaseConfirmDialogEvents = UiSchema.TaggedEnum({
	Confirmed: {
		ontoRef: Schema.String,
		onto: Schema.String,
		expectedBranchRef: Schema.String,
		expectedHeadOid: Schema.String,
		expectedOntoOid: Schema.String,
		expectedUpstreamCommitCount: Schema.Finite,
	},
	Closed: {},
});
export type RebaseConfirmDialogEvents = typeof RebaseConfirmDialogEvents.Type;

function pluralCommits(count: number): string {
	return count === 1 ? "1 commit" : `${count} commits`;
}

function pluralMergeCommits(count: number): string {
	return count === 1 ? "1 merge commit" : `${count} merge commits`;
}

/** Confirms a plain rebase that drops merge commits (AC-091), skips patch-equivalent commits, or rewrites commits already on the upstream (AC-061). */
export const RebaseConfirmDialog = Html.component({
	name: "RebaseConfirmDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		plan: RebasePlanSchema,
	}),
	model: Schema.Struct({}),
	message: RebaseConfirmDialogMessage,
	events: RebaseConfirmDialogEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: () => ({}),
	update: {
		ClickedConfirm: ($) => {
			if (readOperationGate($.reads.operations, $.props.repositoryId).busy) {
				return $.model;
			}
			const { plan } = $.props;
			return $.emit(
				RebaseConfirmDialogEvents.Confirmed({
					ontoRef: plan.ontoRef,
					onto: plan.onto,
					expectedBranchRef: plan.branchRef,
					expectedHeadOid: plan.headOid,
					expectedOntoOid: plan.ontoOid,
					expectedUpstreamCommitCount: plan.upstreamCommitCount,
				}),
			);
		},
		ClickedCancel: ($) => $.emit(RebaseConfirmDialogEvents.Closed()),
	},
	view: (h) => {
		const { plan } = h.props;
		const gate = readOperationGate(h.reads.operations, h.props.repositoryId);
		const upstream = plan.upstream ?? "the upstream";
		const summaryCopy =
			plan.replayedCommitCount > 0
				? `${pluralCommits(plan.replayedCommitCount)} of ${plan.branch} will be replayed on top of ${plan.onto}.`
				: `No commits of ${plan.branch} will remain after rebasing onto ${plan.onto}.`;
		return h.dialog
			.modal(true)
			.class("branch-dialog")
			.attrs({
				"aria-labelledby": "rebase-confirm-dialog-title",
				"data-dialog": "rebase-confirm",
			})
			.on("cancel", RebaseConfirmDialogMessage.ClickedCancel())
			.children(
				h.div.class("branch-dialog-form").children(
					h.div
						.class("branch-dialog-header")
						.children(
							h.h2
								.attrs({ id: "rebase-confirm-dialog-title" })
								.class("branch-dialog-title")
								.children(`Rebase ${plan.branch} onto ${plan.onto}?`),
						),
					h.p.class("branch-dialog-copy").children(summaryCopy),
					plan.mergeCommitCount > 0
						? h.div
								.class("branch-dialog-warning")
								.attrs({ role: "alert", "data-warning": "merge-commits" })
								.children(
									h.strong.children("Merge commits will be dropped"),
									h.p.children(
										`${pluralMergeCommits(plan.mergeCommitCount)} will not be kept: ${plan.mergeCommitCount === 1 ? "its" : "their"} commits are replayed in a line instead.`,
									),
								)
						: View.text(""),
					plan.skippedCommitCount > 0
						? h.div
								.class("branch-dialog-warning")
								.attrs({ role: "alert", "data-warning": "skipped-commits" })
								.children(
									h.strong.children("Patch-equivalent commits will be skipped"),
									h.p.children(
										`${pluralCommits(plan.skippedCommitCount)} already ${plan.skippedCommitCount === 1 ? "matches" : "match"} changes on ${plan.onto} and will be dropped during the rebase.`,
									),
								)
						: View.text(""),
					plan.upstreamCommitCount > 0
						? h.div
								.class("branch-dialog-warning")
								.attrs({ role: "alert", "data-warning": "force-push" })
								.children(
									h.strong.children("Force push needed afterward"),
									h.p.children(
										`${pluralCommits(plan.upstreamCommitCount)} to rewrite ${plan.upstreamCommitCount === 1 ? "is" : "are"} already on ${upstream}. Updating it after the rebase needs a force push with lease.`,
									),
								)
						: View.text(""),
					h.div.class("branch-dialog-actions").children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", RebaseConfirmDialogMessage.ClickedCancel())
							.children("Cancel"),
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-primary")
							.disabled(gate.busy)
							.attrs(
								gate.busy
									? {
											title: `Unavailable while ${gate.operation ?? "a git operation"} is running`,
										}
									: {},
							)
							.on("click", RebaseConfirmDialogMessage.ClickedConfirm())
							.children(`Rebase ${plan.branch}`),
					),
				),
			);
	},
});
