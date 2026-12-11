import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import {
	DEFAULT_DIFF_VIEWPORT_HEIGHT,
	type DiffRow,
	DiffRowSchema,
	flattenDiffRows,
} from "../commit-detail";
import type { WorkingCopyEntry, WorkingCopyFileDiff } from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import { toggleDiffLineSelection } from "./line-selection";
import {
	DiscardUnstagedResultSchema,
	WorkingCopyFileDiffSchema,
} from "./working-copy-ipc-schemas";
import { workingCopyEntryKey } from "./working-copy-node";

export const WORKING_COPY_SECTION_PAGE_SIZE = 200;

export const WorkingCopySectionId = Schema.Literals(["unstaged", "staged"]);
export type WorkingCopySectionId = typeof WorkingCopySectionId.Type;

const DiscardEntryKindSchema = Schema.Literals(["tracked", "untracked"]);

export const DiscardTargetItemSchema = Schema.Struct({
	path: Schema.String,
	pathBytes: Schema.Array(Schema.Finite),
	kind: DiscardEntryKindSchema,
});
export type DiscardTargetItem = typeof DiscardTargetItemSchema.Type;

const PendingDiscardModeSchema = Schema.Literals(["single", "selected", "all"]);
export type PendingDiscardMode = typeof PendingDiscardModeSchema.Type;

const PendingDiscardSchema = Schema.Struct({
	mode: PendingDiscardModeSchema,
	targets: Schema.Array(DiscardTargetItemSchema),
	hasConflictedExcluded: Schema.Boolean,
});
export type PendingDiscard = typeof PendingDiscardSchema.Type;

const WorkingCopyDiffPhase = Schema.Literals([
	"idle",
	"loading",
	"ready",
	"error",
]);

const WorkingCopyMutationErrorSchema = Schema.Struct({
	action: Schema.String,
	error: CommandErrorSchema,
});
export type WorkingCopyMutationError =
	typeof WorkingCopyMutationErrorSchema.Type;

export const WorkingCopyPanelModel = Schema.Struct({
	unstagedLimit: Schema.Finite,
	stagedLimit: Schema.Finite,
	focusSection: Schema.NullOr(WorkingCopySectionId),
	focusIndex: Schema.NullOr(Schema.Finite),
	selectedForDiscardKeys: Schema.Array(Schema.String),
	pendingDiscard: Schema.NullOr(PendingDiscardSchema),
	discarding: Schema.Boolean,
	discardError: Schema.NullOr(CommandErrorSchema),
	diffPhase: WorkingCopyDiffPhase,
	loadedEntryKey: Schema.NullOr(Schema.String),
	diff: Schema.NullOr(WorkingCopyFileDiffSchema),
	diffRows: Schema.Array(DiffRowSchema),
	diffError: Schema.NullOr(CommandErrorSchema),
	diffGeneration: Schema.Finite,
	diffScrollResetToken: Schema.Finite,
	diffScrollTop: Schema.Finite,
	diffViewportHeight: Schema.Finite,
	selectedLineKeys: Schema.Array(Schema.String),
	selectionAnchorKey: Schema.NullOr(Schema.String),
	mutationError: Schema.NullOr(WorkingCopyMutationErrorSchema),
	lastSeenCompletedOperationRevision: Schema.Finite,
	lastSeenStatusRevision: Schema.Finite,
});
export type WorkingCopyPanelModel = typeof WorkingCopyPanelModel.Type;

export const WorkingCopyPanelMessage = UiSchema.TaggedEnum({
	ClickedEntry: { entryKey: Schema.String },
	ClickedShowMore: { section: WorkingCopySectionId },
	ClickedStash: {},
	ClickedClose: {},
	ToggledDiscardSelection: { entryKey: Schema.String },
	RequestedDiscardSingle: { entryKey: Schema.String },
	RequestedDiscardSelected: {},
	RequestedDiscardAll: {},
	CancelledDiscard: {},
	ConfirmedDiscard: {},
	SucceededDiscard: { result: DiscardUnstagedResultSchema },
	FailedDiscard: { error: CommandErrorSchema },
	DismissedDiscardError: {},
	CommittedChanges: { hash: Schema.String, amended: Schema.Boolean },
	RequestedReload: {},
	ObservedWorkingCopySync: {
		selectedEntryKey: Schema.NullOr(Schema.String),
		statusRevision: Schema.Finite,
	},
	ChangedOperationState: {},
	RequestedRetryFileDiff: {},
	SucceededLoadFileDiff: {
		entryKey: Schema.String,
		diff: WorkingCopyFileDiffSchema,
		generation: Schema.Finite,
	},
	FailedLoadFileDiff: {
		entryKey: Schema.String,
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	ScrolledDiff: { top: Schema.Finite },
	ResizedDiffViewport: { height: Schema.Finite },
	ToggledDiffLine: {
		hunkIndex: Schema.Finite,
		lineIndex: Schema.Finite,
		shiftKey: Schema.Boolean,
	},
	ClearedLineSelection: {},
	ClickedStageFile: {
		pathBytes: Schema.Array(Schema.Finite),
		oldPathBytes: Schema.NullOr(Schema.Array(Schema.Finite)),
	},
	ClickedUnstageFile: {
		pathBytes: Schema.Array(Schema.Finite),
		oldPathBytes: Schema.NullOr(Schema.Array(Schema.Finite)),
	},
	ClickedStageLines: {},
	ClickedUnstageLines: {},
	SucceededStageFile: {},
	FailedStageFile: { error: CommandErrorSchema },
	SucceededUnstageFile: {},
	FailedUnstageFile: { error: CommandErrorSchema },
	SucceededStageLines: {},
	FailedStageLines: { error: CommandErrorSchema },
	SucceededUnstageLines: {},
	FailedUnstageLines: { error: CommandErrorSchema },
	DismissedMutationError: {},
});
export type WorkingCopyPanelMessage = typeof WorkingCopyPanelMessage.Type;

export const WorkingCopyPanelEvents = UiSchema.TaggedEnum({
	SelectedEntry: { entryKey: Schema.String },
	MutatedWorkingCopy: {},
	RequestedStash: {},
	RequestedClose: {},
	DialogOpenChanged: { open: Schema.Boolean },
	Committed: { hash: Schema.String, amended: Schema.Boolean },
	RequestedReload: {},
});
export type WorkingCopyPanelEvents = typeof WorkingCopyPanelEvents.Type;

export function findWorkingCopyEntry(
	entries: ReadonlyArray<WorkingCopyEntry>,
	entryKey: string | null,
): WorkingCopyEntry | null {
	if (entryKey === null) {
		return null;
	}
	return (
		entries.find((entry) => workingCopyEntryKey(entry) === entryKey) ?? null
	);
}

export function createInitialWorkingCopyPanelModel(
	selectedEntryKey: string | null,
	entries: ReadonlyArray<WorkingCopyEntry>,
	statusRevision: number,
): {
	readonly model: WorkingCopyPanelModel;
	readonly initialEntry: WorkingCopyEntry | null;
} {
	const initialEntry = findWorkingCopyEntry(entries, selectedEntryKey);
	return {
		model: {
			unstagedLimit: WORKING_COPY_SECTION_PAGE_SIZE,
			stagedLimit: WORKING_COPY_SECTION_PAGE_SIZE,
			focusSection: null,
			focusIndex: null,
			selectedForDiscardKeys: [],
			pendingDiscard: null,
			discarding: false,
			discardError: null,
			diffPhase: initialEntry !== null ? "loading" : "idle",
			loadedEntryKey: initialEntry !== null ? selectedEntryKey : null,
			diff: null,
			diffRows: [],
			diffError: null,
			diffGeneration: initialEntry !== null ? 1 : 0,
			diffScrollResetToken: initialEntry !== null ? 1 : 0,
			diffScrollTop: 0,
			diffViewportHeight: DEFAULT_DIFF_VIEWPORT_HEIGHT,
			selectedLineKeys: [],
			selectionAnchorKey: null,
			mutationError: null,
			lastSeenCompletedOperationRevision: 0,
			lastSeenStatusRevision: statusRevision,
		},
		initialEntry,
	};
}

export function beginEntryDiffLoad(
	model: WorkingCopyPanelModel,
	entryKey: string,
	preserveExistingOnSameKey: boolean,
): { readonly model: WorkingCopyPanelModel; readonly generation: number } {
	const generation = model.diffGeneration + 1;
	const sameKey =
		preserveExistingOnSameKey && model.loadedEntryKey === entryKey;
	const diffScrollResetToken =
		model.loadedEntryKey !== entryKey
			? model.diffScrollResetToken + 1
			: model.diffScrollResetToken;
	return {
		generation,
		model: {
			...model,
			focusSection: null,
			focusIndex: null,
			diffPhase: sameKey && model.diff !== null ? "ready" : "loading",
			loadedEntryKey: entryKey,
			diff: sameKey ? model.diff : null,
			diffRows: sameKey ? model.diffRows : [],
			diffError: null,
			diffGeneration: generation,
			diffScrollResetToken,
			diffScrollTop: sameKey ? model.diffScrollTop : 0,
			selectedLineKeys: sameKey ? model.selectedLineKeys : [],
			selectionAnchorKey: sameKey ? model.selectionAnchorKey : null,
		},
	};
}

export function clearEntryDiffModel(
	model: WorkingCopyPanelModel,
): WorkingCopyPanelModel {
	return {
		...model,
		diffPhase: "idle",
		loadedEntryKey: null,
		diff: null,
		diffRows: [],
		diffError: null,
		diffGeneration: model.diffGeneration + 1,
		diffScrollResetToken: model.diffScrollResetToken + 1,
		diffScrollTop: 0,
		selectedLineKeys: [],
		selectionAnchorKey: null,
	};
}

export function applyLoadedWorkingCopyDiff(
	model: WorkingCopyPanelModel,
	entryKey: string,
	diff: WorkingCopyFileDiff,
	generation: number,
): WorkingCopyPanelModel {
	if (
		generation !== model.diffGeneration ||
		entryKey !== model.loadedEntryKey
	) {
		return model;
	}
	const diffRows: ReadonlyArray<DiffRow> = flattenDiffRows(diff.diff);
	const sameFingerprint =
		model.diff !== null &&
		model.diff.side === diff.side &&
		model.diff.diff.path === diff.diff.path &&
		model.diff.diffFingerprint === diff.diffFingerprint &&
		diff.diffFingerprint.length > 0;
	const sameTarget =
		model.diff !== null &&
		model.diff.side === diff.side &&
		model.diff.diff.path === diff.diff.path;

	return {
		...model,
		diffPhase: "ready",
		diff,
		diffRows,
		diffError: null,
		diffScrollTop: sameTarget ? model.diffScrollTop : 0,
		selectedLineKeys: sameFingerprint ? model.selectedLineKeys : [],
		selectionAnchorKey: sameFingerprint ? model.selectionAnchorKey : null,
	};
}

export function applyFailedWorkingCopyDiff(
	model: WorkingCopyPanelModel,
	entryKey: string,
	error: WorkingCopyMutationError["error"],
	generation: number,
): WorkingCopyPanelModel {
	if (
		generation !== model.diffGeneration ||
		entryKey !== model.loadedEntryKey
	) {
		return model;
	}
	return {
		...model,
		diffPhase: "error",
		diff: null,
		diffRows: [],
		diffError: error,
		selectedLineKeys: [],
		selectionAnchorKey: null,
	};
}

export function applyLineToggle(
	model: WorkingCopyPanelModel,
	hunkIndex: number,
	lineIndex: number,
	shiftKey: boolean,
): WorkingCopyPanelModel {
	if (model.diff === null || !model.diff.canStageLines) {
		return model;
	}
	const next = toggleDiffLineSelection(
		model.selectedLineKeys,
		model.selectionAnchorKey,
		model.diffRows,
		hunkIndex,
		lineIndex,
		shiftKey,
	);
	return {
		...model,
		selectedLineKeys: next.selectedKeys,
		selectionAnchorKey: next.anchorKey,
	};
}
