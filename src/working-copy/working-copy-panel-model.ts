import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import {
	Review,
	ReviewWindow,
	finishReviewRequest,
	initialReview,
	reviewFiles,
	requestDiff,
	jumpToFile,
	prepareReviewFile,
} from "../commit-detail";
import type { WorkingCopyEntry, WorkingCopyFileDiff } from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import { toggleDiffLineSelection } from "./line-selection";
import {
	DiscardUnstagedResultSchema,
	WorkingCopyFileDiffSchema,
} from "./working-copy-ipc-schemas";
import { isConflictedEntry, workingCopyEntryKey } from "./working-copy-node";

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

const WorkingCopyMutationErrorSchema = Schema.Struct({
	action: Schema.String,
	error: CommandErrorSchema,
});
export type WorkingCopyMutationError =
	typeof WorkingCopyMutationErrorSchema.Type;

const FileRange = Schema.Struct({ start: Schema.Finite, end: Schema.Finite });
export type FileRange = typeof FileRange.Type;

export const WorkingCopyPanelModel = Schema.Struct({
	unstagedRange: FileRange,
	stagedRange: FileRange,
	focusSection: Schema.NullOr(WorkingCopySectionId),
	focusIndex: Schema.NullOr(Schema.Finite),
	selectedForDiscardKeys: Schema.Array(Schema.String),
	pendingDiscard: Schema.NullOr(PendingDiscardSchema),
	discarding: Schema.Boolean,
	discardError: Schema.NullOr(CommandErrorSchema),
	review: Review,
	files: reviewFiles(WorkingCopyFileDiffSchema),
	lineEntryKey: Schema.NullOr(Schema.String),
	selectedLineKeys: Schema.Array(Schema.String),
	selectionAnchorKey: Schema.NullOr(Schema.String),
	mutationError: Schema.NullOr(WorkingCopyMutationErrorSchema),
	lastSeenCompletedOperationRevision: Schema.Finite,
	lastSeenStatusRevision: Schema.Finite,
});
export type WorkingCopyPanelModel = typeof WorkingCopyPanelModel.Type;

const lineMutationFailure = {
	entryKey: Schema.String,
	expectedFingerprint: Schema.String,
	error: CommandErrorSchema,
};

export const WorkingCopyPanelMessage = UiSchema.TaggedEnum({
	ClickedEntry: { entryKey: Schema.String },
	ClickedShowMore: {
		section: WorkingCopySectionId,
		range: FileRange,
		previous: Schema.Boolean,
	},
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
		reviewOpen: Schema.Boolean,
		selectedEntryKey: Schema.NullOr(Schema.String),
		statusRevision: Schema.Finite,
	},
	ChangedOperationState: {},
	RequestedRetryFileDiff: { entryKey: Schema.String },
	ClickedCloseReview: {},
	ToggledFile: { key: Schema.String },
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
	MeasuredReview: { window: ReviewWindow },
	ToggledDiffLine: {
		entryKey: Schema.String,
		hunkIndex: Schema.Finite,
		lineIndex: Schema.Finite,
		shiftKey: Schema.Boolean,
	},
	ClearedLineSelection: {},
	ClickedFileAction: { entryKey: Schema.String },
	ClickedStageLines: {},
	ClickedUnstageLines: {},
	SucceededStageFile: {},
	FailedStageFile: { error: CommandErrorSchema },
	SucceededUnstageFile: {},
	FailedUnstageFile: { error: CommandErrorSchema },
	SucceededStageLines: {},
	FailedStageLines: lineMutationFailure,
	SucceededUnstageLines: {},
	FailedUnstageLines: lineMutationFailure,
	DismissedMutationError: {},
});
export type WorkingCopyPanelMessage = typeof WorkingCopyPanelMessage.Type;

export const WorkingCopyPanelEvents = UiSchema.TaggedEnum({
	SelectedEntry: { entryKey: Schema.String },
	MutatedWorkingCopy: {},
	RequestedStash: {},
	RequestedClose: {},
	RequestedCloseReview: {},
	DialogOpenChanged: { open: Schema.Boolean },
	Committed: { hash: Schema.String, amended: Schema.Boolean },
	RequestedReload: {},
});
export type WorkingCopyPanelEvents = typeof WorkingCopyPanelEvents.Type;

// A scroll can jump thousands of files. Only explicit paging grows the list.
export function visibleFileRange(
	range: FileRange,
	entries: ReadonlyArray<WorkingCopyEntry>,
	selectedKey: string | null,
): FileRange {
	const selected =
		selectedKey === null
			? -1
			: entries.findIndex(
					(entry) => workingCopyEntryKey(entry) === selectedKey,
				);
	if (
		range.start < entries.length &&
		(selected === -1 || (selected >= range.start && selected < range.end))
	) {
		return { start: range.start, end: Math.min(entries.length, range.end) };
	}
	const start = Math.max(0, selected + 1 - WORKING_COPY_SECTION_PAGE_SIZE);
	return {
		start,
		end: Math.min(entries.length, start + WORKING_COPY_SECTION_PAGE_SIZE),
	};
}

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
	const selected = findWorkingCopyEntry(entries, selectedEntryKey);
	const initialEntry =
		selected !== null && !isConflictedEntry(selected) ? selected : null;
	return {
		model: {
			unstagedRange: { start: 0, end: WORKING_COPY_SECTION_PAGE_SIZE },
			stagedRange: { start: 0, end: WORKING_COPY_SECTION_PAGE_SIZE },
			focusSection: null,
			focusIndex: null,
			selectedForDiscardKeys: [],
			pendingDiscard: null,
			discarding: false,
			discardError: null,
			review:
				initialEntry !== null && selectedEntryKey !== null
					? requestDiff(
							jumpToFile(initialReview(), selectedEntryKey),
							selectedEntryKey,
						)
					: initialReview(),
			files: {},
			lineEntryKey: null,
			selectedLineKeys: [],
			selectionAnchorKey: null,
			mutationError: null,
			lastSeenCompletedOperationRevision: 0,
			lastSeenStatusRevision: statusRevision,
		},
		initialEntry,
	};
}

export function completeWorkingCopyDiff(
	model: WorkingCopyPanelModel,
	entryKey: string,
	generation: number,
	result:
		| { diff: WorkingCopyFileDiff }
		| { error: WorkingCopyMutationError["error"] },
): WorkingCopyPanelModel {
	const { review, key } = finishReviewRequest(
		model.review,
		generation,
		entryKey,
	);
	if (key === null)
		return review === model.review ? model : { ...model, review };
	const previous = model.files[entryKey];
	const same =
		previous !== undefined &&
		"diff" in previous &&
		"diff" in result &&
		previous.diff.diffFingerprint.length > 0 &&
		previous.diff.diffFingerprint === result.diff.diffFingerprint;
	const version = model.lastSeenStatusRevision;
	return {
		...model,
		review,
		files: {
			...model.files,
			[entryKey]:
				"error" in result
					? { ...result, version }
					: prepareReviewFile(result.diff, version),
		},
		...(model.lineEntryKey === entryKey && !same
			? { lineEntryKey: null, selectedLineKeys: [], selectionAnchorKey: null }
			: {}),
	};
}

export function applyLineToggle(
	model: WorkingCopyPanelModel,
	entryKey: string,
	hunkIndex: number,
	lineIndex: number,
	shiftKey: boolean,
): WorkingCopyPanelModel {
	const result = model.files[entryKey];
	if (
		result === undefined ||
		"error" in result ||
		!result.diff.canStageLines ||
		result.version !== model.lastSeenStatusRevision
	)
		return model;
	const same = model.lineEntryKey === entryKey;
	const next = toggleDiffLineSelection(
		same ? model.selectedLineKeys : [],
		same ? model.selectionAnchorKey : null,
		result.rows,
		hunkIndex,
		lineIndex,
		shiftKey,
	);
	return {
		...model,
		lineEntryKey: entryKey,
		selectedLineKeys: next.selectedKeys,
		selectionAnchorKey: next.anchorKey,
	};
}

export function failLineMutation(
	model: WorkingCopyPanelModel,
	action: "Stage lines" | "Unstage lines",
	{
		entryKey,
		expectedFingerprint,
		error,
	}: Extract<
		WorkingCopyPanelMessage,
		{ _tag: "FailedStageLines" | "FailedUnstageLines" }
	>,
) {
	const file = model.files[entryKey];
	// Git reports stale fingerprints as generic failures. Revalidate only the rejected snapshot.
	const files =
		file && "diff" in file && file.diff.diffFingerprint === expectedFingerprint
			? { ...model.files, [entryKey]: { ...file, version: null } }
			: model.files;
	return { ...model, files, mutationError: { action, error } };
}

export const clearedLinesPatch = {
	mutationError: null,
	lineEntryKey: null,
	selectedLineKeys: [],
	selectionAnchorKey: null,
} as const;
