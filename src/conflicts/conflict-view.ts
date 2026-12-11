import { Layer, Schema } from "effect";
import { Command, Component } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";
import { conflictBlockTextareaRef } from "./conflict-block-segment";
import {
	buildWholeFileResolveCmd,
	LoadConflictFile,
	ResolveConflictFile,
} from "./conflict-commands";
import {
	CachedConflictDraftSchema,
	chooseBlockResolution,
	editBlockResultText,
	editContextSegmentText,
	resetBlockResolution,
} from "./conflict-resolution-state";
import { assembleResolvedText } from "./conflict-text-assembly";
import {
	ConflictViewEvents,
	ConflictViewMessage,
	ConflictViewModel,
	createDraftForConflictFile,
	createInitialConflictModel,
	draftChangeEventIfActive,
	findActiveConflictedEntry,
} from "./conflict-view-model";
import { renderConflictView } from "./conflict-view-render";
import { ConflictsIpc } from "./conflicts-ipc";
import { ConflictedWorkingCopyEntrySchema } from "./conflicts-ipc-schemas";

export { LoadConflictFile, ResolveConflictFile };

export const ConflictViewNoDeps = Html.component({
	name: "ConflictView",
	props: Schema.Struct({
		repositoryId: Schema.String,
		conflictedEntries: Schema.Array(ConflictedWorkingCopyEntrySchema),
		selectedEntryKey: Schema.NullOr(Schema.String),
		savedDraft: Schema.optionalKey(Schema.NullOr(CachedConflictDraftSchema)),
		overrideIncomingLabel: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
	model: ConflictViewModel,
	message: ConflictViewMessage,
	events: ConflictViewEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: ($) => {
		const activeEntry = findActiveConflictedEntry(
			$.props.conflictedEntries,
			$.props.selectedEntryKey,
		);
		const initialModel = createInitialConflictModel(activeEntry !== null);
		if (activeEntry === null) {
			return initialModel;
		}
		return $.set(initialModel).run(
			LoadConflictFile.make({
				repositoryId: $.props.repositoryId,
				pathBytes: activeEntry.pathBytes,
				generation: 1,
			}),
		);
	},
	update: {
		RequestedRetryLoad: ($) => {
			const activeEntry = findActiveConflictedEntry(
				$.props.conflictedEntries,
				$.props.selectedEntryKey,
			);
			if (activeEntry === null) {
				return $.model;
			}
			const generation = $.model.loadGeneration + 1;
			return $.evolve({
				phase: "loading",
				loadError: null,
				pendingDeleteConfirmation: false,
				loadGeneration: generation,
			}).run(
				LoadConflictFile.make({
					repositoryId: $.props.repositoryId,
					pathBytes: activeEntry.pathBytes,
					generation,
				}),
			);
		},
		SucceededLoad: ($, { file, generation }) => {
			if (generation !== $.model.loadGeneration) {
				return $.model;
			}
			return $.evolve({
				phase: "ready",
				conflictFile: file,
				loadError: null,
				resolveError: null,
				expandedContextSegments: {},
				pendingDeleteConfirmation: false,
				draft: createDraftForConflictFile(file, $.props.savedDraft ?? null),
			});
		},
		FailedLoad: ($, { error, generation }) => {
			if (generation !== $.model.loadGeneration) {
				return $.model;
			}
			return $.evolve({
				phase: "error",
				pendingDeleteConfirmation: false,
				loadError: error,
			});
		},
		ClickedFile: ($, { entryKey }) =>
			$.emit(ConflictViewEvents.SelectedFile({ entryKey })),
		ClickedBackToGraph: ($) => $.emit(ConflictViewEvents.RequestedClose()),
		ChoseBlockResolution: ($, { blockIndex, choice }) => {
			const file = $.model.conflictFile;
			if (
				file === null ||
				file.content.kind !== "text" ||
				$.model.draft === null
			) {
				return $.model;
			}
			const nextDraft = chooseBlockResolution(
				$.model.draft,
				file.content.segments,
				blockIndex,
				choice,
			);
			const next = $.evolve({ draft: nextDraft, resolveError: null });
			const ev = draftChangeEventIfActive(
				file,
				$.props.conflictedEntries,
				$.props.selectedEntryKey,
				nextDraft,
			);
			return ev !== null ? next.emit(ev) : next;
		},
		EditedBlockResult: ($, { blockIndex, text }) => {
			const file = $.model.conflictFile;
			if (file === null || $.model.draft === null) {
				return $.model;
			}
			const nextDraft = editBlockResultText($.model.draft, blockIndex, text);
			const next = $.evolve({ draft: nextDraft, resolveError: null });
			const ev = draftChangeEventIfActive(
				file,
				$.props.conflictedEntries,
				$.props.selectedEntryKey,
				nextDraft,
			);
			return ev !== null ? next.emit(ev) : next;
		},
		ResetBlockResolution: ($, { blockIndex }) => {
			const file = $.model.conflictFile;
			if (file === null || $.model.draft === null) {
				return $.model;
			}
			const nextDraft = resetBlockResolution($.model.draft, blockIndex);
			const next = $.evolve({ draft: nextDraft, resolveError: null });
			const ev = draftChangeEventIfActive(
				file,
				$.props.conflictedEntries,
				$.props.selectedEntryKey,
				nextDraft,
			);
			return ev !== null ? next.emit(ev) : next;
		},
		EditedContextSegment: ($, { segmentIndex, text }) => {
			const file = $.model.conflictFile;
			if (file === null || $.model.draft === null) {
				return $.model;
			}
			const nextDraft = editContextSegmentText(
				$.model.draft,
				segmentIndex,
				text,
			);
			const next = $.evolve({ draft: nextDraft, resolveError: null });
			const ev = draftChangeEventIfActive(
				file,
				$.props.conflictedEntries,
				$.props.selectedEntryKey,
				nextDraft,
			);
			return ev !== null ? next.emit(ev) : next;
		},
		ExpandedContextSegment: ($, { segmentIndex }) =>
			$.evolve({
				expandedContextSegments: {
					...$.model.expandedContextSegments,
					[String(segmentIndex)]: true,
				},
			}),
		ClickedMarkResolved: ($) => {
			const gate = readOperationGate($.reads.operations, $.props.repositoryId);
			if (
				gate.busy ||
				$.model.resolving ||
				$.model.conflictFile === null ||
				$.model.conflictFile.content.kind !== "text" ||
				$.model.draft === null
			) {
				return $.model;
			}
			const { segments, conflictCount, lineEnding } =
				$.model.conflictFile.content;
			const assembled = assembleResolvedText(
				segments,
				$.model.draft,
				lineEnding,
			);
			if (!assembled.ok) {
				const blockNum = assembled.firstUnresolvedBlock + 1;
				return $.evolve({
					draft: {
						...$.model.draft,
						highlightedUnresolvedBlock: assembled.firstUnresolvedBlock,
						unresolvedNotice: `Resolve all conflict blocks before marking resolved. Conflict ${blockNum} of ${conflictCount} is still unresolved.`,
					},
				}).run(
					HtmlCommand.Focus.make({
						ref: conflictBlockTextareaRef(assembled.firstUnresolvedBlock),
						options: { preventScroll: false },
					}).pipe(Command.asNoop),
				);
			}

			return $.evolve({
				resolving: true,
				resolveError: null,
				draft: {
					...$.model.draft,
					highlightedUnresolvedBlock: null,
					unresolvedNotice: null,
				},
			}).run(
				ResolveConflictFile.make({
					repositoryId: $.props.repositoryId,
					pathBytes: $.model.conflictFile.pathBytes,
					expectedVersion: $.model.conflictFile.version,
					resolution: { kind: "text", content: assembled.content },
				}),
			);
		},
		ClickedWholeFileResolution: ($, { resolution }) => {
			const gate = readOperationGate($.reads.operations, $.props.repositoryId);
			if (gate.busy || $.model.resolving || $.model.conflictFile === null) {
				return $.model;
			}
			return $.evolve({
				resolving: true,
				pendingDeleteConfirmation: false,
				resolveError: null,
			}).run(
				buildWholeFileResolveCmd(
					$.props.repositoryId,
					$.model.conflictFile,
					resolution,
				),
			);
		},
		RequestedDeleteConfirmation: ($) =>
			$.evolve({ pendingDeleteConfirmation: true }),
		CancelledDeleteConfirmation: ($) =>
			$.evolve({ pendingDeleteConfirmation: false }),
		ConfirmedDeleteFile: ($) => {
			const gate = readOperationGate($.reads.operations, $.props.repositoryId);
			if (gate.busy || $.model.resolving || $.model.conflictFile === null) {
				return $.model;
			}
			return $.evolve({
				resolving: true,
				pendingDeleteConfirmation: false,
				resolveError: null,
			}).run(
				buildWholeFileResolveCmd($.props.repositoryId, $.model.conflictFile, {
					kind: "deleteFile",
				}),
			);
		},
		SucceededResolve: ($, { result }) =>
			$.evolve({
				resolving: false,
				pendingDeleteConfirmation: false,
				resolveError: null,
			}).emit(
				ConflictViewEvents.ResolvedFile({
					path: result.path,
					remainingConflictCount: result.remainingConflictCount,
				}),
			),
		FailedResolve: ($, { error }) =>
			$.evolve({
				resolving: false,
				resolveError: error,
			}),
		DismissedResolveError: ($) => $.evolve({ resolveError: null }),
	},
	view: (h, model) =>
		renderConflictView(h, {
			conflictedEntries: h.props.conflictedEntries,
			activeEntry: findActiveConflictedEntry(
				h.props.conflictedEntries,
				h.props.selectedEntryKey,
			),
			model,
			overrideIncomingLabel: h.props.overrideIncomingLabel ?? null,
			busy:
				model.resolving ||
				readOperationGate(h.reads.operations, h.props.repositoryId).busy,
		}),
});

export const ConflictView = ConflictViewNoDeps.pipe(
	Component.provide(
		Layer.mergeAll(LoadConflictFile.layer, ResolveConflictFile.layer).pipe(
			Layer.provideMerge(ConflictsIpc.layerTauri),
		),
	),
);
