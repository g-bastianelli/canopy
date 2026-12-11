import { Effect, Layer, Schema } from "effect";
import { Command, Component } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";
import type { WorkingCopyEntry } from "../ipc/bindings";
import { WorkingCopyIpc } from "./working-copy-ipc";
import { WorkingCopyStatusSchema } from "./working-copy-ipc-schemas";
import {
	isDiscardableUnstagedEntry,
	workingCopyEntryKey,
} from "./working-copy-node";
import {
	type DiscardTargetItem,
	WORKING_COPY_SECTION_PAGE_SIZE,
	DiscardTargetItemSchema,
	WorkingCopyPanelEvents,
	WorkingCopyPanelMessage,
	WorkingCopyPanelModel,
} from "./working-copy-panel-model";
import {
	renderWorkingCopyPanel,
	revealedStagedEntryRef,
	revealedUnstagedEntryRef,
} from "./working-copy-panel-view";

function assertNeverSection(value: never): never {
	throw new Error(`Unexpected working-copy section: ${JSON.stringify(value)}`);
}

function toDiscardTargetItem(entry: WorkingCopyEntry): DiscardTargetItem {
	return {
		path: entry.path,
		pathBytes: [...entry.pathBytes],
		kind: entry.changeType === "untracked" ? "untracked" : "tracked",
	};
}

function isPanelBusy(
	operations: { readonly runningByRepository: Record<string, string> },
	repositoryId: string,
	discarding: boolean,
): boolean {
	return discarding || readOperationGate(operations, repositoryId).busy;
}

export class DiscardUnstagedChanges extends Command.Service<DiscardUnstagedChanges>()(
	"working-copy/DiscardUnstagedChanges",
	{
		args: {
			repositoryId: Schema.String,
			targets: Schema.Array(DiscardTargetItemSchema),
		},
		success: WorkingCopyPanelMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* WorkingCopyIpc;
			return (args: {
				readonly repositoryId: string;
				readonly targets: ReadonlyArray<DiscardTargetItem>;
			}) =>
				ipc
					.discardUnstagedChanges(
						args.repositoryId,
						args.targets.map((target) => ({
							pathBytes: [...target.pathBytes],
							kind: target.kind,
						})),
					)
					.pipe(
						Effect.match({
							onSuccess: (result) =>
								WorkingCopyPanelMessage.SucceededDiscard({ result }),
							onFailure: (error) =>
								WorkingCopyPanelMessage.FailedDiscard({ error }),
						}),
					);
		}),
	);
}

export const WorkingCopyPanelNoDeps = Html.component({
	name: "WorkingCopyPanel",
	props: Schema.Struct({
		repositoryId: Schema.String,
		headCommitHash: Schema.NullOr(Schema.String),
		status: WorkingCopyStatusSchema,
		selectedEntryKey: Schema.NullOr(Schema.String),
	}),
	model: WorkingCopyPanelModel,
	message: WorkingCopyPanelMessage,
	events: WorkingCopyPanelEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: () => ({
		unstagedLimit: WORKING_COPY_SECTION_PAGE_SIZE,
		stagedLimit: WORKING_COPY_SECTION_PAGE_SIZE,
		focusSection: null,
		focusIndex: null,
		selectedForDiscardKeys: [],
		pendingDiscard: null,
		discarding: false,
		discardError: null,
	}),
	update: {
		ClickedEntry: ($, { entryKey }) =>
			$.evolve({ focusSection: null, focusIndex: null }).emit(
				WorkingCopyPanelEvents.SelectedEntry({ entryKey }),
			),
		ClickedShowMore: ($, { section }) => {
			switch (section) {
				case "unstaged": {
					const previousLimit = $.model.unstagedLimit;
					return $.evolve({
						unstagedLimit: previousLimit + WORKING_COPY_SECTION_PAGE_SIZE,
						focusSection: "unstaged",
						focusIndex: previousLimit,
					}).run(
						HtmlCommand.Focus.make({
							ref: revealedUnstagedEntryRef,
							options: { preventScroll: false },
						}).pipe(Command.asNoop),
					);
				}
				case "staged": {
					const previousLimit = $.model.stagedLimit;
					return $.evolve({
						stagedLimit: previousLimit + WORKING_COPY_SECTION_PAGE_SIZE,
						focusSection: "staged",
						focusIndex: previousLimit,
					}).run(
						HtmlCommand.Focus.make({
							ref: revealedStagedEntryRef,
							options: { preventScroll: false },
						}).pipe(Command.asNoop),
					);
				}
				default: {
					return assertNeverSection(section);
				}
			}
		},
		ClickedClose: ($) => $.emit(WorkingCopyPanelEvents.RequestedClose()),
		ToggledDiscardSelection: ($, { entryKey }) => {
			const isDiscardable = $.props.status.entries.some(
				(entry) =>
					isDiscardableUnstagedEntry(entry) &&
					workingCopyEntryKey(entry) === entryKey,
			);
			if (!isDiscardable) {
				return $.model;
			}
			const nextKeys = $.model.selectedForDiscardKeys.includes(entryKey)
				? $.model.selectedForDiscardKeys.filter((key) => key !== entryKey)
				: [...$.model.selectedForDiscardKeys, entryKey];
			return $.evolve({ selectedForDiscardKeys: nextKeys });
		},
		RequestedDiscardSingle: ($, { entryKey }) => {
			if (
				isPanelBusy(
					$.reads.operations,
					$.props.repositoryId,
					$.model.discarding,
				)
			) {
				return $.model;
			}
			const match = $.props.status.entries.find(
				(entry) =>
					isDiscardableUnstagedEntry(entry) &&
					workingCopyEntryKey(entry) === entryKey,
			);
			if (match === undefined) {
				return $.model;
			}
			return $.evolve({
				pendingDiscard: {
					mode: "single",
					targets: [toDiscardTargetItem(match)],
					hasConflictedExcluded: false,
				},
				discardError: null,
			}).emit(WorkingCopyPanelEvents.DialogOpenChanged({ open: true }));
		},
		RequestedDiscardSelected: ($) => {
			if (
				isPanelBusy(
					$.reads.operations,
					$.props.repositoryId,
					$.model.discarding,
				)
			) {
				return $.model;
			}
			const selectedSet = new Set($.model.selectedForDiscardKeys);
			const targets = $.props.status.entries
				.filter(
					(entry) =>
						isDiscardableUnstagedEntry(entry) &&
						selectedSet.has(workingCopyEntryKey(entry)),
				)
				.map(toDiscardTargetItem);
			if (targets.length === 0) {
				return $.model;
			}
			return $.evolve({
				pendingDiscard: {
					mode: "selected",
					targets,
					hasConflictedExcluded: false,
				},
				discardError: null,
			}).emit(WorkingCopyPanelEvents.DialogOpenChanged({ open: true }));
		},
		RequestedDiscardAll: ($) => {
			if (
				isPanelBusy(
					$.reads.operations,
					$.props.repositoryId,
					$.model.discarding,
				)
			) {
				return $.model;
			}
			const targets = $.props.status.entries
				.filter(isDiscardableUnstagedEntry)
				.map(toDiscardTargetItem);
			if (targets.length === 0) {
				return $.model;
			}
			const hasConflictedExcluded = $.props.status.entries.some(
				(entry) =>
					entry.side === "unstaged" &&
					(entry.conflicted || entry.changeType === "conflicted"),
			);
			return $.evolve({
				pendingDiscard: {
					mode: "all",
					targets,
					hasConflictedExcluded,
				},
				discardError: null,
			}).emit(WorkingCopyPanelEvents.DialogOpenChanged({ open: true }));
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
			if (
				$.model.pendingDiscard === null ||
				isPanelBusy(
					$.reads.operations,
					$.props.repositoryId,
					$.model.discarding,
				)
			) {
				return $.model;
			}
			const targets = $.model.pendingDiscard.targets;
			return $.evolve({
				pendingDiscard: null,
				discarding: true,
				discardError: null,
			})
				.emit(WorkingCopyPanelEvents.DialogOpenChanged({ open: false }))
				.run(
					DiscardUnstagedChanges.make({
						repositoryId: $.props.repositoryId,
						targets,
					}),
				);
		},
		SucceededDiscard: ($) =>
			$.evolve({
				discarding: false,
				selectedForDiscardKeys: [],
			}),
		FailedDiscard: ($, { error }) =>
			$.evolve({
				discarding: false,
				discardError: error,
			}),
		DismissedDiscardError: ($) => $.evolve({ discardError: null }),
		CommittedChanges: ($, { hash, amended }) =>
			$.emit(WorkingCopyPanelEvents.Committed({ hash, amended })),
		RequestedReload: ($) => $.emit(WorkingCopyPanelEvents.RequestedReload()),
	},
	view: (h, model) =>
		renderWorkingCopyPanel(
			h,
			h.props.repositoryId,
			h.props.headCommitHash,
			h.props.status,
			h.props.selectedEntryKey,
			model,
			isPanelBusy(h.reads.operations, h.props.repositoryId, model.discarding),
		),
});

export const WorkingCopyPanel = WorkingCopyPanelNoDeps.pipe(
	Component.provide(
		DiscardUnstagedChanges.layer.pipe(
			Layer.provideMerge(WorkingCopyIpc.layerTauri),
		),
	),
);
