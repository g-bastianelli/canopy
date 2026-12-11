import { Effect, Layer, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";
import {
	PullRequestStateKey,
	readOpenOrDraftPullRequestForRemoteBranch,
} from "../pull-requests";
import { BranchesIpc } from "./branches-ipc";
import { RemoteBranchDeletePlanSchema } from "./branches-ipc-schemas";
import {
	DeleteRemoteBranchDialogMessage,
	DeleteRemoteBranchDialogModel,
} from "./delete-remote-branch-dialog-state";
import { renderDeleteRemoteBranchDialogView } from "./delete-remote-branch-dialog-view";

export { DeleteRemoteBranchDialogMessage };

export class InspectRemoteBranchDelete extends Command.Service<InspectRemoteBranchDelete>()(
	"branches/InspectRemoteBranchDelete",
	{
		args: {
			repositoryId: Schema.String,
			remote: Schema.String,
			branch: Schema.String,
		},
		success: DeleteRemoteBranchDialogMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* BranchesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly remote: string;
				readonly branch: string;
			}) =>
				ipc
					.inspectRemoteBranchDelete(
						args.repositoryId,
						args.remote,
						args.branch,
					)
					.pipe(
						Effect.match({
							onSuccess: (plan) =>
								DeleteRemoteBranchDialogMessage.SucceededInspect({ plan }),
							onFailure: (error) =>
								DeleteRemoteBranchDialogMessage.FailedInspect({ error }),
						}),
					);
		}),
	);
}

export const DeleteRemoteBranchDialogEvents = UiSchema.TaggedEnum({
	Confirmed: {
		remote: Schema.String,
		branch: Schema.String,
		expectedRemoteBranch: Schema.String,
		expectedTipHash: Schema.String,
		expectedUnreachableCommitCount: Schema.Finite,
	},
	Closed: {},
});
export type DeleteRemoteBranchDialogEvents =
	typeof DeleteRemoteBranchDialogEvents.Type;

export const DeleteRemoteBranchDialogNoDeps = Html.component({
	name: "DeleteRemoteBranchDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		remote: Schema.String,
		branch: Schema.String,
		initialPlan: Schema.NullOr(RemoteBranchDeletePlanSchema),
		confirmationChanged: Schema.Boolean,
	}),
	model: DeleteRemoteBranchDialogModel,
	message: DeleteRemoteBranchDialogMessage,
	events: DeleteRemoteBranchDialogEvents,
	reads: {
		operations: OperationStateKey,
		pullRequests: PullRequestStateKey,
	},
}).make({
	init: ($) => {
		if ($.props.initialPlan !== null) {
			return $.set({
				phase: "ready",
				plan: $.props.initialPlan,
				error: null,
			});
		}
		return $.set({
			phase: "loading",
			plan: null,
			error: null,
		}).run(
			InspectRemoteBranchDelete.make({
				repositoryId: $.props.repositoryId,
				remote: $.props.remote,
				branch: $.props.branch,
			}),
		);
	},
	update: {
		SucceededInspect: ($, { plan }) =>
			$.evolve({
				phase: "ready",
				plan,
				error: null,
			}),
		FailedInspect: ($, { error }) =>
			$.evolve({
				phase: "error",
				error,
			}),
		ClickedConfirmDelete: ($) => {
			if (readOperationGate($.reads.operations, $.props.repositoryId).busy) {
				return $.model;
			}
			if ($.model.phase !== "ready" || $.model.plan?.kind !== "confirm") {
				return $.model;
			}
			return $.emit(
				DeleteRemoteBranchDialogEvents.Confirmed({
					remote: $.model.plan.remote,
					branch: $.model.plan.branch,
					expectedRemoteBranch: $.model.plan.remoteBranch,
					expectedTipHash: $.model.plan.tipHash,
					expectedUnreachableCommitCount: $.model.plan.unreachableCommitCount,
				}),
			);
		},
		ClickedCancel: ($) => $.emit(DeleteRemoteBranchDialogEvents.Closed()),
	},
	view: (h, model) => {
		const prBranch =
			model.plan?.kind === "confirm" ? model.plan.remoteBranch : h.props.branch;
		return renderDeleteRemoteBranchDialogView(
			h,
			{
				remote: h.props.remote,
				branch: h.props.branch,
				phase: model.phase,
				plan: model.plan,
				openOrDraftPr: readOpenOrDraftPullRequestForRemoteBranch(
					h.reads.pullRequests,
					h.props.repositoryId,
					h.props.remote,
					prBranch,
				),
				error: model.error,
				busy: readOperationGate(h.reads.operations, h.props.repositoryId).busy,
				confirmationChanged: h.props.confirmationChanged,
			},
			{
				onConfirm: DeleteRemoteBranchDialogMessage.ClickedConfirmDelete(),
				onCancel: DeleteRemoteBranchDialogMessage.ClickedCancel(),
			},
		);
	},
});

export const DeleteRemoteBranchDialog = DeleteRemoteBranchDialogNoDeps.pipe(
	Component.provide(
		InspectRemoteBranchDelete.layer.pipe(
			Layer.provideMerge(BranchesIpc.layerTauri),
		),
	),
);
