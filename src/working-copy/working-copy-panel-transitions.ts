import { Schema, Stream } from "effect";
import { Command, Mount } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import {
	initialReview,
	requestDiff,
	jumpToFile,
	measureReview,
	nextReviewFile,
	type ReviewWindow,
} from "../commit-detail";
import type { OperationStateValue } from "../components";
import type { WorkingCopyEntry } from "../ipc/bindings";
import {
	isConflictedEntry,
	workingCopyAnchor,
	workingCopyEntryKey,
} from "./working-copy-node";
import { selectedKeysToDiffLineRefs } from "./line-selection";
import {
	LoadWorkingCopyFileDiff,
	StageWorkingCopyFile,
	StageWorkingCopyLines,
	UnstageWorkingCopyFile,
	UnstageWorkingCopyLines,
} from "./working-copy-commands";
import { isPanelBusy } from "./working-copy-discard-transitions";
import {
	type FileRange,
	type WorkingCopyPanelModel,
	type WorkingCopySectionId,
	WORKING_COPY_SECTION_PAGE_SIZE,
	WorkingCopyPanelMessage,
	createInitialWorkingCopyPanelModel,
	findWorkingCopyEntry,
} from "./working-copy-panel-model";
import {
	revealedStagedEntryRef,
	revealedUnstagedEntryRef,
} from "./working-copy-panel-view";

export function planInitialPanelTransition(
	repositoryId: string,
	selectedEntryKey: string | null,
	entries: ReadonlyArray<WorkingCopyEntry>,
	statusRevision: number,
) {
	const initial = createInitialWorkingCopyPanelModel(
		selectedEntryKey,
		entries,
		statusRevision,
	);
	const cmd =
		initial.initialEntry !== null && selectedEntryKey !== null
			? makeLoadDiffCommand(
					repositoryId,
					selectedEntryKey,
					initial.initialEntry,
					initial.model.review.generation,
				)
			: null;
	return { model: initial.model, cmd };
}

export function planShowMoreTransition(
	section: WorkingCopySectionId,
	{ start, end }: FileRange,
	previous: boolean,
) {
	const range = previous
		? { start: Math.max(0, start - WORKING_COPY_SECTION_PAGE_SIZE), end }
		: { start, end: end + WORKING_COPY_SECTION_PAGE_SIZE };
	return {
		patch: {
			...(section === "unstaged"
				? { unstagedRange: range }
				: { stagedRange: range }),
			focusSection: section,
			focusIndex: previous ? start - 1 : end,
		},
		cmd: HtmlCommand.Focus.make({
			ref:
				section === "unstaged"
					? revealedUnstagedEntryRef
					: revealedStagedEntryRef,
			options: { preventScroll: false },
		}).pipe(Command.asNoop),
	};
}

export function planMeasuredReview(
	model: WorkingCopyPanelModel,
	repositoryId: string,
	entries: ReadonlyArray<WorkingCopyEntry>,
	window: ReviewWindow,
) {
	const measured = measureReview(
		model.review,
		model.files,
		window,
		model.selectedLineKeys.length > 0 ? model.lineEntryKey : null,
	);
	const conflicts = new Set(
		entries.filter(isConflictedEntry).map(workingCopyEntryKey),
	);
	const key = nextReviewFile(
		measured.review,
		measured.files,
		model.lastSeenStatusRevision,
		conflicts,
	);
	const next = { ...model, ...measured };
	return key === null
		? { model: next, cmd: null }
		: planEntryDiff(next, repositoryId, entries, key);
}

export function planEntryDiff(
	model: WorkingCopyPanelModel,
	repositoryId: string,
	entries: ReadonlyArray<WorkingCopyEntry>,
	entryKey: string,
) {
	if (model.review.loadingKey === entryKey) return { model, cmd: null };
	const entry = findWorkingCopyEntry(entries, entryKey);
	if (entry === null || isConflictedEntry(entry)) return { model, cmd: null };
	const review = requestDiff(model.review, entryKey);
	return {
		model: { ...model, review },
		cmd: makeLoadDiffCommand(repositoryId, entryKey, entry, review.generation),
	};
}

export function planEntryClickTransition(
	model: WorkingCopyPanelModel,
	repositoryId: string,
	entries: ReadonlyArray<WorkingCopyEntry>,
	entryKey: string,
) {
	const next = {
		...model,
		focusSection: null,
		focusIndex: null,
		mutationError: null,
		review: jumpToFile(model.review, entryKey),
	};
	return model.files[entryKey]?.version !== model.lastSeenStatusRevision
		? planEntryDiff(next, repositoryId, entries, entryKey)
		: { model: next, cmd: null };
}

export function planFileMutationCommand(
	entry: WorkingCopyEntry | null,
	operations: OperationStateValue,
	repositoryId: string,
	discarding: boolean,
) {
	if (
		!entry ||
		isConflictedEntry(entry) ||
		isPanelBusy(operations, repositoryId, discarding)
	)
		return null;
	const args = {
		repositoryId,
		pathBytes: entry.pathBytes,
		oldPathBytes: entry.changeType === "renamed" ? entry.oldPathBytes : null,
	};
	return entry.side === "unstaged"
		? StageWorkingCopyFile.make(args)
		: UnstageWorkingCopyFile.make(args);
}

function makeLoadDiffCommand(
	repositoryId: string,
	entryKey: string,
	entry: WorkingCopyEntry,
	generation: number,
) {
	return LoadWorkingCopyFileDiff.make({
		repositoryId,
		entryKey,
		side: entry.side,
		pathBytes: entry.pathBytes,
		oldPathBytes: entry.changeType === "renamed" ? entry.oldPathBytes : null,
		generation,
	});
}

export const ObserveWorkingCopySync = Mount.makeStream(
	"ObserveWorkingCopySync",
	{
		args: {
			reviewOpen: Schema.Boolean,
			selectedEntryKey: Schema.NullOr(Schema.String),
			statusRevision: Schema.Finite,
		},
	},
	(_node: HTMLElement, _initial, changes) => changes.pipe(Stream.drop(1)),
);

export function planWorkingCopySyncTransition(
	model: WorkingCopyPanelModel,
	repositoryId: string,
	entries: ReadonlyArray<WorkingCopyEntry>,
	selectedEntryKey: string | null,
	statusRevision: number,
	reviewOpen: boolean,
) {
	if (!reviewOpen) {
		return {
			model: {
				...model,
				review: initialReview(model.review.generation),
				lastSeenStatusRevision: statusRevision,
				files: {},
				lineEntryKey: null,
				selectedLineKeys: [],
				selectionAnchorKey: null,
			},
			cmd: null,
		};
	}
	if (
		statusRevision === model.lastSeenStatusRevision &&
		selectedEntryKey === model.review.target
	)
		return { model, cmd: null };
	const byAnchor = new Map<string, string>();
	for (const entry of entries) {
		if (!isConflictedEntry(entry))
			byAnchor.set(workingCopyAnchor(entry), workingCopyEntryKey(entry));
	}
	const keys = new Set(byAnchor.values());
	// Carry the measured space across a status change without retaining obsolete keys.
	const previous = model.review.window;
	let activeKey: string | null = null;
	const measured = [];
	for (const file of previous.files) {
		const key =
			file.anchor === undefined ? file.key : byAnchor.get(file.anchor);
		if (key === undefined || !keys.has(key)) continue;
		if (file.key === previous.activeKey) activeKey = key;
		measured.push({ ...file, key });
	}
	const files = Object.fromEntries(
		Object.entries(model.files).filter(([key]) => keys.has(key)),
	);
	const review = {
		...model.review,
		window: { ...previous, activeKey, files: measured },
		loadingKey: null,
		target: selectedEntryKey,
		revision: model.review.revision + 1,
		heights: Object.fromEntries(
			Object.entries(model.review.heights).filter(([key]) => keys.has(key)),
		),
		collapsed: model.review.collapsed.filter((key) => keys.has(key)),
	};
	const next = {
		...model,
		review,
		files,
		lastSeenStatusRevision: statusRevision,
		...(model.lineEntryKey !== null && !keys.has(model.lineEntryKey)
			? { lineEntryKey: null, selectedLineKeys: [], selectionAnchorKey: null }
			: {}),
	};
	const key = activeKey ?? selectedEntryKey;
	return key === null || review.collapsed.includes(key)
		? { model: next, cmd: null }
		: planEntryDiff(next, repositoryId, entries, key);
}

export function planLineMutationCommand(
	side: WorkingCopyEntry["side"],
	operations: OperationStateValue,
	repositoryId: string,
	entries: ReadonlyArray<WorkingCopyEntry>,
	model: WorkingCopyPanelModel,
) {
	if (isPanelBusy(operations, repositoryId, model.discarding)) {
		return null;
	}
	const selectedEntryKey = model.lineEntryKey;
	if (selectedEntryKey === null) return null;
	const entry = findWorkingCopyEntry(entries, selectedEntryKey);
	const file = model.files[selectedEntryKey];
	if (
		file === undefined ||
		"error" in file ||
		file.version !== model.lastSeenStatusRevision
	)
		return null;
	const diff = file.diff;
	if (
		entry === null ||
		isConflictedEntry(entry) ||
		entry.side !== side ||
		diff.side !== side ||
		!diff.canStageLines
	) {
		return null;
	}
	const selectedLines = selectedKeysToDiffLineRefs(
		model.selectedLineKeys,
		file.rows,
	);
	if (selectedLines.length === 0) {
		return null;
	}
	return side === "unstaged"
		? StageWorkingCopyLines.make({
				repositoryId,
				pathBytes: entry.pathBytes,
				selectedLines,
				entryKey: selectedEntryKey,
				expectedFingerprint: diff.diffFingerprint,
			})
		: UnstageWorkingCopyLines.make({
				repositoryId,
				pathBytes: entry.pathBytes,
				oldPathBytes:
					entry.changeType === "renamed" ? entry.oldPathBytes : null,
				selectedLines,
				entryKey: selectedEntryKey,
				expectedFingerprint: diff.diffFingerprint,
			});
}

export function buildWorkingCopySyncMount(
	selectedEntryKey: string | null,
	statusRevision: number | undefined,
	reviewOpen: boolean,
) {
	return ObserveWorkingCopySync({
		reviewOpen,
		selectedEntryKey,
		statusRevision: statusRevision ?? 0,
	}).pipe(
		Mount.map((args) => WorkingCopyPanelMessage.ObservedWorkingCopySync(args)),
	);
}
