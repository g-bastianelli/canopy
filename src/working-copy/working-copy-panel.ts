import { Schema } from "effect";
import { Component, Mount } from "effect/ui";
import { Html } from "effect/ui/html";
import { ObserveDiffViewport } from "../commit-detail";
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
import { WorkingCopyStatusSchema } from "./working-copy-ipc-schemas";
import {
	isPanelBusy,
	planConfirmedDiscardCommand,
	planRequestedDiscard,
	toggleDiscardSelectionKeys,
} from "./working-copy-discard-transitions";
import {
	WorkingCopyPanelEvents,
	WorkingCopyPanelMessage,
	WorkingCopyPanelModel,
	applyFailedWorkingCopyDiff,
	applyLineToggle,
	applyLoadedWorkingCopyDiff,
} from "./working-copy-panel-model";
import {
	ObserveWorkingCopySync,
	planEntryClickTransition,
	planFileMutationCommand,
	planInitialPanelTransition,
	planLineMutationCommand,
	planRetryDiffTransition,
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
			$.props.selectedEntryKey,
			$.props.status.entries,
			$.props.statusRevision ?? 0,
		);
		return initial.cmd !== null
			? $.set(initial.model).run(initial.cmd)
			: initial.model;
	},
	update: {
		ClickedEntry: ($, { entryKey }) => {
			const plan = planEntryClickTransition(
				$.model,
				$.props.repositoryId,
				$.props.status.entries,
				entryKey,
			);
			return plan === null
				? $.evolve({ focusSection: null, focusIndex: null }).emit(
						WorkingCopyPanelEvents.SelectedEntry({ entryKey }),
					)
				: $.set(plan.model)
						.emit(WorkingCopyPanelEvents.SelectedEntry({ entryKey }))
						.run(plan.cmd);
		},
		ClickedShowMore: ($, { section }) => {
			const plan = planShowMoreTransition($.model, section);
			return $.evolve(plan.patch).run(plan.cmd);
		},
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
				$.props.repositoryId,
				$.props.status.entries,
				$.model.selectedForDiscardKeys,
				$.model.discarding,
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
				$.props.repositoryId,
				$.props.status.entries,
				$.model.selectedForDiscardKeys,
				$.model.discarding,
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
				$.props.repositoryId,
				$.props.status.entries,
				$.model.selectedForDiscardKeys,
				$.model.discarding,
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
		ObservedWorkingCopySync: ($, { selectedEntryKey, statusRevision }) => {
			const plan = planWorkingCopySyncTransition(
				$.model,
				$.props.repositoryId,
				$.props.status.entries,
				selectedEntryKey,
				statusRevision,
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
		RequestedRetryFileDiff: ($) => {
			const plan = planRetryDiffTransition(
				$.model,
				$.props.repositoryId,
				$.props.status.entries,
				$.props.selectedEntryKey,
			);
			return plan !== null ? $.set(plan.model).run(plan.cmd) : $.model;
		},
		SucceededLoadFileDiff: ($, { entryKey, diff, generation }) =>
			applyLoadedWorkingCopyDiff($.model, entryKey, diff, generation),
		FailedLoadFileDiff: ($, { entryKey, error, generation }) =>
			applyFailedWorkingCopyDiff($.model, entryKey, error, generation),
		ScrolledDiff: ($, { top }) => $.evolve({ diffScrollTop: Math.max(0, top) }),
		ResizedDiffViewport: ($, { height }) =>
			height > 0 && height !== $.model.diffViewportHeight
				? $.evolve({ diffViewportHeight: height })
				: $.model,
		ToggledDiffLine: ($, { hunkIndex, lineIndex, shiftKey }) =>
			applyLineToggle($.model, hunkIndex, lineIndex, shiftKey),
		ClearedLineSelection: ($) =>
			$.evolve({ selectedLineKeys: [], selectionAnchorKey: null }),
		ClickedStageFile: ($, { pathBytes, oldPathBytes }) => {
			const cmd = planFileMutationCommand(
				"unstaged",
				$.reads.operations,
				$.props.repositoryId,
				$.model.discarding,
				pathBytes,
				oldPathBytes,
			);
			return cmd !== null
				? $.evolve({ mutationError: null }).run(cmd)
				: $.model;
		},
		ClickedUnstageFile: ($, { pathBytes, oldPathBytes }) => {
			const cmd = planFileMutationCommand(
				"staged",
				$.reads.operations,
				$.props.repositoryId,
				$.model.discarding,
				pathBytes,
				oldPathBytes,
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
				$.props.selectedEntryKey,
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
				$.props.selectedEntryKey,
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
			$.evolve({
				mutationError: null,
				selectedLineKeys: [],
				selectionAnchorKey: null,
			}).emit(WorkingCopyPanelEvents.MutatedWorkingCopy()),
		FailedStageLines: ($, { error }) =>
			$.evolve({ mutationError: { action: "Stage lines", error } }),
		SucceededUnstageLines: ($) =>
			$.evolve({
				mutationError: null,
				selectedLineKeys: [],
				selectionAnchorKey: null,
			}).emit(WorkingCopyPanelEvents.MutatedWorkingCopy()),
		FailedUnstageLines: ($, { error }) =>
			$.evolve({ mutationError: { action: "Unstage lines", error } }),
		DismissedMutationError: ($) => $.evolve({ mutationError: null }),
	},
	view: (h, model) => {
		const gate = readOperationGate(h.reads.operations, h.props.repositoryId);
		return renderWorkingCopyPanel(
			h,
			h.props.repositoryId,
			h.props.headCommitHash,
			h.props.status,
			h.props.selectedEntryKey,
			model,
			gate,
			isPanelBusy(h.reads.operations, h.props.repositoryId, model.discarding),
			ObserveWorkingCopySync({
				selectedEntryKey: h.props.selectedEntryKey,
				statusRevision: h.props.statusRevision ?? 0,
			}).pipe(
				Mount.map(({ selectedEntryKey, statusRevision }) =>
					WorkingCopyPanelMessage.ObservedWorkingCopySync({
						selectedEntryKey,
						statusRevision,
					}),
				),
			),
			ObserveDiffViewport({ diffGeneration: model.diffScrollResetToken }).pipe(
				Mount.map((height) =>
					WorkingCopyPanelMessage.ResizedDiffViewport({ height }),
				),
			),
		);
	},
});

export const WorkingCopyPanel = WorkingCopyPanelNoDeps.pipe(
	Component.provide(workingCopyCommandLayers),
);
