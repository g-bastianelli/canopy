import { Effect, Layer, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";
import { WorktreeActivation } from "../worktrees";
import { BranchesIpc } from "./branches-ipc";
import {
	LocalBranchDeletePlanSchema,
	WorktreeDeleteOfferSchema,
} from "./branches-ipc-schemas";
import {
	DeleteBranchDialogMessage,
	DeleteBranchDialogModel,
} from "./delete-branch-dialog-state";
import { renderDeleteBranchDialogView } from "./delete-branch-dialog-view";

export { DeleteBranchDialogMessage };

export class InspectLocalBranchDelete extends Command.Service<InspectLocalBranchDelete>()(
	"branches/InspectLocalBranchDelete",
	{
		args: {
			repositoryId: Schema.String,
			branchName: Schema.String,
		},
		success: DeleteBranchDialogMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* BranchesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly branchName: string;
			}) =>
				ipc.inspectLocalBranchDelete(args.repositoryId, args.branchName).pipe(
					Effect.match({
						onSuccess: (plan) =>
							DeleteBranchDialogMessage.SucceededInspect({ plan }),
						onFailure: (error) =>
							DeleteBranchDialogMessage.FailedInspect({ error }),
					}),
				);
		}),
	);
}

export const DeleteBranchDialogEvents = UiSchema.TaggedEnum({
	Confirmed: {
		branchName: Schema.String,
		expectedTipHash: Schema.String,
		expectedUnreachableCommitCount: Schema.Finite,
	},
	ConfirmedDeleteWorktree: {
		branchName: Schema.String,
		offer: WorktreeDeleteOfferSchema,
	},
	RequestedOpenWorktree: { worktree: WorktreeActivation },
	Closed: {},
});
export type DeleteBranchDialogEvents = typeof DeleteBranchDialogEvents.Type;

export const DeleteBranchDialogNoDeps = Html.component({
	name: "DeleteBranchDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		branchName: Schema.String,
		initialPlan: Schema.NullOr(LocalBranchDeletePlanSchema),
		confirmationChanged: Schema.Boolean,
	}),
	model: DeleteBranchDialogModel,
	message: DeleteBranchDialogMessage,
	events: DeleteBranchDialogEvents,
	reads: { operations: OperationStateKey },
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
			InspectLocalBranchDelete.make({
				repositoryId: $.props.repositoryId,
				branchName: $.props.branchName,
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
				DeleteBranchDialogEvents.Confirmed({
					branchName: $.model.plan.branch,
					expectedTipHash: $.model.plan.tipHash,
					expectedUnreachableCommitCount: $.model.plan.unreachableCommitCount,
				}),
			);
		},
		ClickedOpenInParadev: ($) => {
			if (
				$.model.phase !== "ready" ||
				$.model.plan?.kind !== "refusedCheckedOutInWorktree" ||
				$.model.plan.paradevWorkspace === null
			) {
				return $.model;
			}
			return $.emit(
				DeleteBranchDialogEvents.RequestedOpenWorktree({
					worktree: {
						destination: "paradev",
						name: $.model.plan.worktreeName,
						path: $.model.plan.worktreePath,
						isMissing: $.model.plan.worktreeIsMissing,
						missingReason: null,
					},
				}),
			);
		},
		ClickedDeleteWorktree: ($) => {
			if (readOperationGate($.reads.operations, $.props.repositoryId).busy) {
				return $.model;
			}
			const plan = $.model.plan;
			if (
				$.model.phase !== "ready" ||
				plan?.kind !== "refusedCheckedOutInWorktree" ||
				plan.worktreeDelete === null
			) {
				return $.model;
			}
			return $.emit(
				DeleteBranchDialogEvents.ConfirmedDeleteWorktree({
					branchName: plan.branch,
					offer: plan.worktreeDelete,
				}),
			);
		},
		ClickedCancel: ($) => $.emit(DeleteBranchDialogEvents.Closed()),
	},
	view: (h, model) =>
		renderDeleteBranchDialogView(
			h,
			{
				branchName: h.props.branchName,
				phase: model.phase,
				plan: model.plan,
				error: model.error,
				busy: readOperationGate(h.reads.operations, h.props.repositoryId).busy,
				confirmationChanged: h.props.confirmationChanged,
			},
			{
				onConfirm: DeleteBranchDialogMessage.ClickedConfirmDelete(),
				onOpenInParadev: DeleteBranchDialogMessage.ClickedOpenInParadev(),
				onDeleteWorktree: DeleteBranchDialogMessage.ClickedDeleteWorktree(),
				onCancel: DeleteBranchDialogMessage.ClickedCancel(),
			},
		),
});

export const DeleteBranchDialog = DeleteBranchDialogNoDeps.pipe(
	Component.provide(
		InspectLocalBranchDelete.layer.pipe(
			Layer.provideMerge(BranchesIpc.layerTauri),
		),
	),
);
