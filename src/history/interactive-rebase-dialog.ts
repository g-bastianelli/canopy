import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";
import {
	InteractiveRebaseEntrySchema,
	InteractiveRebasePlanSchema,
	isInteractiveRebaseAction,
} from "./history-changes-ipc-schemas";
import { renderInteractiveRebaseDialog } from "./interactive-rebase-dialog-view";
import {
	buildInteractiveRebaseEntries,
	createInteractiveRebaseList,
	InteractiveRebaseListStateSchema,
	moveInteractiveRebaseRow,
	setInteractiveRebaseAction,
	setRewordMessage,
	setSquashMessage,
	validateInteractiveRebaseList,
} from "./interactive-rebase-list";

const InteractiveRebaseDialogMessage = UiSchema.TaggedEnum({
	MovedRow: {
		index: Schema.Finite,
		direction: Schema.Literals(["up", "down"]),
	},
	ChangedAction: {
		oid: Schema.String,
		rawAction: Schema.String,
	},
	UpdatedRewordMessage: {
		oid: Schema.String,
		value: Schema.String,
	},
	UpdatedSquashMessage: {
		anchorOid: Schema.String,
		value: Schema.String,
	},
	ClickedStart: {},
	ClickedCancel: {},
});

export const InteractiveRebaseDialogEvents = UiSchema.TaggedEnum({
	Confirmed: {
		baseOid: Schema.String,
		expectedBranchRef: Schema.String,
		expectedHeadOid: Schema.String,
		expectedUpstreamCommitCount: Schema.Finite,
		entries: Schema.Array(InteractiveRebaseEntrySchema),
	},
	Closed: {},
});
export type InteractiveRebaseDialogEvents =
	typeof InteractiveRebaseDialogEvents.Type;

/** Interactive rebase editor for reordering commits, picking actions, and editing reword/squash messages (AC-058, AC-090, AC-088, AC-061, AC-071). */
export const InteractiveRebaseDialog = Html.component({
	name: "InteractiveRebaseDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		plan: InteractiveRebasePlanSchema,
	}),
	model: InteractiveRebaseListStateSchema,
	message: InteractiveRebaseDialogMessage,
	events: InteractiveRebaseDialogEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: ($) => createInteractiveRebaseList($.props.plan.commits),
	update: {
		MovedRow: ($, { index, direction }) =>
			readOperationGate($.reads.operations, $.props.repositoryId).busy
				? $.model
				: $.set(moveInteractiveRebaseRow($.model, index, direction)),
		ChangedAction: ($, { oid, rawAction }) => {
			if (
				readOperationGate($.reads.operations, $.props.repositoryId).busy ||
				!isInteractiveRebaseAction(rawAction)
			) {
				return $.model;
			}
			return $.set(setInteractiveRebaseAction($.model, oid, rawAction));
		},
		UpdatedRewordMessage: ($, { oid, value }) =>
			readOperationGate($.reads.operations, $.props.repositoryId).busy
				? $.model
				: $.set(setRewordMessage($.model, oid, value)),
		UpdatedSquashMessage: ($, { anchorOid, value }) =>
			readOperationGate($.reads.operations, $.props.repositoryId).busy
				? $.model
				: $.set(setSquashMessage($.model, anchorOid, value)),
		ClickedStart: ($) => {
			if (readOperationGate($.reads.operations, $.props.repositoryId).busy) {
				return $.model;
			}
			if (validateInteractiveRebaseList($.model) !== null) {
				return $.model;
			}
			const { plan } = $.props;
			return $.emit(
				InteractiveRebaseDialogEvents.Confirmed({
					baseOid: plan.baseOid,
					expectedBranchRef: plan.branchRef,
					expectedHeadOid: plan.headOid,
					expectedUpstreamCommitCount: plan.upstreamCommitCount,
					entries: buildInteractiveRebaseEntries($.model),
				}),
			);
		},
		ClickedCancel: ($) => $.emit(InteractiveRebaseDialogEvents.Closed()),
	},
	view: (h, model) =>
		renderInteractiveRebaseDialog(
			h,
			h.props.plan,
			model,
			readOperationGate(h.reads.operations, h.props.repositoryId),
			{
				onMoveUp: (index) =>
					InteractiveRebaseDialogMessage.MovedRow({ index, direction: "up" }),
				onMoveDown: (index) =>
					InteractiveRebaseDialogMessage.MovedRow({ index, direction: "down" }),
				onChangeAction: (oid, rawAction) =>
					InteractiveRebaseDialogMessage.ChangedAction({ oid, rawAction }),
				onUpdateRewordMessage: (oid, value) =>
					InteractiveRebaseDialogMessage.UpdatedRewordMessage({ oid, value }),
				onUpdateSquashMessage: (anchorOid, value) =>
					InteractiveRebaseDialogMessage.UpdatedSquashMessage({
						anchorOid,
						value,
					}),
				onStart: InteractiveRebaseDialogMessage.ClickedStart(),
				onCancel: InteractiveRebaseDialogMessage.ClickedCancel(),
			},
		),
});
