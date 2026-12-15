import { Schema } from "effect";
import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { toggleReviewFile } from "../commit-detail";
import {
	OperationStateKey,
	readCompletedOperationRevision,
	readOperationGate,
} from "../components";
import {
	DiscardUnstagedChanges,
	LoadWorkingCopyFileDiff,
	StageWorkingCopyFile,
	StageWorkingCopyLines,
	UnstageWorkingCopyFile,
	UnstageWorkingCopyLines,
	workingCopyCommandLayers,
} from "./working-copy-commands";
import { isConflictedEntry } from "./working-copy-node";
import { WorkingCopyStatusSchema } from "./working-copy-ipc-schemas";
import {
	canStashWorkingCopy,
	isPanelBusy,
	planConfirmedDiscardCommand,
	planRequestedDiscard,
	toggleDiscardSelectionKeys,
} from "./working-copy-discard-transitions";
import {
	WorkingCopyPanelEvents,
	WorkingCopyPanelMessage,
	WorkingCopyPanelModel,
	completeWorkingCopyDiff,
	findWorkingCopyEntry,
	clearedLinesPatch,
	applyLineToggle,
} from "./working-copy-panel-model";
import {
	ObserveWorkingCopySync,
	buildWorkingCopySyncMount,
	planEntryClickTransition,
	planFileMutationCommand,
	planInitialPanelTransition,
	planLineMutationCommand,
	planEntryDiff,
	planMeasuredReview,
	planShowMoreTransition,
	planWorkingCopySyncTransition,
} from "./working-copy-panel-transitions";
import { renderWorkingCopyPanel } from "./working-copy-panel-view";

export {
	DiscardUnstagedChanges,
	LoadWorkingCopyFileDiff,
	ObserveWorkingCopySync,
	StageWorkingCopyFile,
	StageWorkingCopyLines,
	UnstageWorkingCopyFile,
	UnstageWorkingCopyLines,
};

export const WorkingCopyPanelNoDeps = Html.component({
	name: "WorkingCopyPanel",
	props: Schema.Struct({
		repositoryId: Schema.String,
		headCommitHash: Schema.NullOr(Schema.String),
		status: WorkingCopyStatusSchema,
		reviewOpen: Schema.optionalKey(Schema.Boolean),
		selectedEntryKey: Schema.NullOr(Schema.String),
		statusRevision: Schema.optionalKey(Schema.Finite),
	}),
	model: WorkingCopyPanelModel,
	message: WorkingCopyPanelMessage,
	events: WorkingCopyPanelEvents,
	reads: {
		operations: {
			owner: OperationStateKey,
			onChange: () => WorkingCopyPanelMessage.ChangedOperationState(),
		},
	},
}).make({
	init: ($) => {
		const initial = planInitialPanelTransition(
			$.props.repositoryId,
			$.props.reviewOpen === false ? null : $.props.selectedEntryKey,
			$.props.status.entries,
			$.props.statusRevision ?? 0,
		);
		return initial.cmd !== null
			? $.set(initial.model).run(initial.cmd)
			: initial.model;
	},
	update: {
		ClickedEntry: ($, { entryKey }) => {
			const entry = findWorkingCopyEntry($.props.status.entries, entryKey);
			if (entry === null) return $.model;
			if (isConflictedEntry(entry))
				return $.emit(WorkingCopyPanelEvents.SelectedEntry({ entryKey }));
			const plan = planEntryClickTransition(
				$.model,
				$.props.repositoryId,
				$.props.status.entries,
				entryKey,
			);
			const step = $.set(plan.model).emit(
				WorkingCopyPanelEvents.SelectedEntry({ entryKey }),
			);
			return plan.cmd === null ? step : step.run(plan.cmd);
		},
		ClickedCloseReview: ($) =>
			$.emit(WorkingCopyPanelEvents.RequestedCloseReview()),
		ToggledFile: ($, { key }) =>
			$.evolve({ review: toggleReviewFile($.model.review, key) }),
		ClickedShowMore: ($, { section, range, previous }) => {
			const plan = planShowMoreTransition(section, range, previous);
			return $.evolve(plan.patch).run(plan.cmd);
		},
		ClickedStash: ($) =>
			canStashWorkingCopy(
				$.reads.operations,
				$.props.repositoryId,
				$.model.discarding,
				$.props.status,
			)
				? $.emit(WorkingCopyPanelEvents.RequestedStash())
				: $.model,
		ClickedClose: ($) => $.emit(WorkingCopyPanelEvents.RequestedClose()),
		ToggledDiscardSelection: ($, { entryKey }) => {
			const nextKeys = toggleDiscardSelectionKeys(
				$.props.status.entries,
				$.model.selectedForDiscardKeys,
				entryKey,
			);
			return nextKeys === null
				? $.model
				: $.evolve({ selectedForDiscardKeys: nextKeys });
		},
		RequestedDiscardSingle: ($, { entryKey }) => {
			const pendingDiscard = planRequestedDiscard(
				"single",
				$.reads.operations,
				$.props,
				$.model,
				entryKey,
			);
			return pendingDiscard === null
				? $.model
				: $.evolve({ pendingDiscard, discardError: null }).emit(
						WorkingCopyPanelEvents.DialogOpenChanged({ open: true }),
					);
		},
		RequestedDiscardSelected: ($) => {
			const pendingDiscard = planRequestedDiscard(
				"selected",
				$.reads.operations,
				$.props,
				$.model,
			);
			return pendingDiscard === null
				? $.model
				: $.evolve({ pendingDiscard, discardError: null }).emit(
						WorkingCopyPanelEvents.DialogOpenChanged({ open: true }),
					);
		},
		RequestedDiscardAll: ($) => {
			const pendingDiscard = planRequestedDiscard(
				"all",
				$.reads.operations,
				$.props,
				$.model,
			);
			return pendingDiscard === null
				? $.model
				: $.evolve({ pendingDiscard, discardError: null }).emit(
						WorkingCopyPanelEvents.DialogOpenChanged({ open: true }),
					);
		},
		CancelledDiscard: ($) => {
			if ($.model.pendingDiscard === null) {
				return $.model;
			}
			return $.evolve({ pendingDiscard: null }).emit(
				WorkingCopyPanelEvents.DialogOpenChanged({ open: false }),
			);
		},
		ConfirmedDiscard: ($) => {
			const cmd = planConfirmedDiscardCommand(
				$.reads.operations,
				$.props.repositoryId,
				$.model,
			);
			return cmd === null
				? $.model
				: $.evolve({
						pendingDiscard: null,
						discarding: true,
						discardError: null,
					})
						.emit(WorkingCopyPanelEvents.DialogOpenChanged({ open: false }))
						.run(cmd);
		},
		SucceededDiscard: ($) =>
			$.evolve({ discarding: false, selectedForDiscardKeys: [] }),
		FailedDiscard: ($, { error }) =>
			$.evolve({ discarding: false, discardError: error }),
		DismissedDiscardError: ($) => $.evolve({ discardError: null }),
		CommittedChanges: ($, { hash, amended }) =>
			$.emit(WorkingCopyPanelEvents.Committed({ hash, amended })),
		RequestedReload: ($) => $.emit(WorkingCopyPanelEvents.RequestedReload()),
		ObservedWorkingCopySync: (
			$,
			{ selectedEntryKey, statusRevision, reviewOpen },
		) => {
			const plan = planWorkingCopySyncTransition(
				$.model,
				$.props.repositoryId,
				$.props.status.entries,
				selectedEntryKey,
				statusRevision,
				reviewOpen,
			);
			return plan.cmd !== null
				? $.set(plan.model).run(plan.cmd)
				: $.set(plan.model);
		},
		ChangedOperationState: ($) => {
			const completedRevision = readCompletedOperationRevision(
				$.reads.operations,
				$.props.repositoryId,
			);
			return completedRevision <= $.model.lastSeenCompletedOperationRevision
				? $.model
				: $.evolve({ lastSeenCompletedOperationRevision: completedRevision });
		},
		RequestedRetryFileDiff: ($, { entryKey }) => {
			const plan = planEntryDiff(
				$.model,
				$.props.repositoryId,
				$.props.status.entries,
				entryKey,
			);
			return plan.cmd === null ? $.model : $.set(plan.model).run(plan.cmd);
		},
		SucceededLoadFileDiff: ($, { entryKey, diff, generation }) =>
			completeWorkingCopyDiff($.model, entryKey, generation, { diff }),
		FailedLoadFileDiff: ($, { entryKey, error, generation }) =>
			completeWorkingCopyDiff($.model, entryKey, generation, { error }),
		MeasuredReview: ($, { window }) => {
			if ($.props.reviewOpen === false) return $.model;
			const plan = planMeasuredReview(
				$.model,
				$.props.repositoryId,
				$.props.status.entries,
				window,
			);
			return plan.cmd === null
				? $.set(plan.model)
				: $.set(plan.model).run(plan.cmd);
		},
		ToggledDiffLine: ($, { entryKey, hunkIndex, lineIndex, shiftKey }) =>
			applyLineToggle($.model, entryKey, hunkIndex, lineIndex, shiftKey),
		ClearedLineSelection: ($) =>
			$.evolve({ selectedLineKeys: [], selectionAnchorKey: null }),
		ClickedFileAction: ($, { entryKey }) => {
			const cmd = planFileMutationCommand(
				findWorkingCopyEntry($.props.status.entries, entryKey),
				$.reads.operations,
				$.props.repositoryId,
				$.model.discarding,
			);
			return cmd !== null
				? $.evolve({ mutationError: null }).run(cmd)
				: $.model;
		},
		ClickedStageLines: ($) => {
			const cmd = planLineMutationCommand(
				"unstaged",
				$.reads.operations,
				$.props.repositoryId,
				$.props.status.entries,
				$.model,
			);
			return cmd !== null
				? $.evolve({ mutationError: null }).run(cmd)
				: $.model;
		},
		ClickedUnstageLines: ($) => {
			const cmd = planLineMutationCommand(
				"staged",
				$.reads.operations,
				$.props.repositoryId,
				$.props.status.entries,
				$.model,
			);
			return cmd !== null
				? $.evolve({ mutationError: null }).run(cmd)
				: $.model;
		},
		SucceededStageFile: ($) =>
			$.evolve({ mutationError: null }).emit(
				WorkingCopyPanelEvents.MutatedWorkingCopy(),
			),
		FailedStageFile: ($, { error }) =>
			$.evolve({ mutationError: { action: "Stage file", error } }),
		SucceededUnstageFile: ($) =>
			$.evolve({ mutationError: null }).emit(
				WorkingCopyPanelEvents.MutatedWorkingCopy(),
			),
		FailedUnstageFile: ($, { error }) =>
			$.evolve({ mutationError: { action: "Unstage file", error } }),
		SucceededStageLines: ($) =>
			$.evolve(clearedLinesPatch).emit(
				WorkingCopyPanelEvents.MutatedWorkingCopy(),
			),
		FailedStageLines: ($, { error }) =>
			$.evolve({ mutationError: { action: "Stage lines", error } }),
		SucceededUnstageLines: ($) =>
			$.evolve(clearedLinesPatch).emit(
				WorkingCopyPanelEvents.MutatedWorkingCopy(),
			),
		FailedUnstageLines: ($, { error }) =>
			$.evolve({ mutationError: { action: "Unstage lines", error } }),
		DismissedMutationError: ($) => $.evolve({ mutationError: null }),
	},
	view: (h, model) => {
		const gate = readOperationGate(h.reads.operations, h.props.repositoryId);
		const open = h.props.reviewOpen ?? h.props.selectedEntryKey !== null;
		const syncMount = buildWorkingCopySyncMount(
			h.props.selectedEntryKey,
			h.props.statusRevision,
			open,
		);
		return renderWorkingCopyPanel(
			h,
			h.props.repositoryId,
			h.props.headCommitHash,
			h.props.status,
			h.props.selectedEntryKey,
			model,
			gate,
			isPanelBusy(h.reads.operations, h.props.repositoryId, model.discarding),
			syncMount,
			open,
		);
	},
});

export const WorkingCopyPanel = WorkingCopyPanelNoDeps.pipe(
	Component.provide(workingCopyCommandLayers),
);
