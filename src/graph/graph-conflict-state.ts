import type { CachedConflictDraft, TextConflictDraft } from "../conflicts";
import type { WorkingCopyEntry, WorkingCopyStatus } from "../ipc/bindings";
import { WORKING_COPY_ROW_ID, workingCopyEntryKey } from "../working-copy";
import type { GraphViewModel } from "./graph-view-model";

export function resolveWorkingCopyEntrySelection(
	selectedRowId: string | null,
	selectedEntryKey: string | null,
	workingCopy: WorkingCopyStatus,
): string | null {
	if (selectedRowId !== WORKING_COPY_ROW_ID || selectedEntryKey === null) {
		return null;
	}
	return workingCopy.entries.some(
		(entry) => workingCopyEntryKey(entry) === selectedEntryKey,
	)
		? selectedEntryKey
		: null;
}

export function findConflictedEntries(
	entries: ReadonlyArray<WorkingCopyEntry>,
): Array<WorkingCopyEntry> {
	return entries.filter(
		(entry) => entry.conflicted || entry.changeType === "conflicted",
	);
}

export function resolveActiveConflictEntryKey(
	conflictedEntries: ReadonlyArray<WorkingCopyEntry>,
	selectedEntryKey: string | null,
): string | null {
	if (conflictedEntries.length === 0) {
		return null;
	}
	if (selectedEntryKey !== null) {
		const found = conflictedEntries.find(
			(entry) => workingCopyEntryKey(entry) === selectedEntryKey,
		);
		if (found !== undefined) {
			return selectedEntryKey;
		}
	}
	const first = conflictedEntries[0];
	return first !== undefined ? workingCopyEntryKey(first) : null;
}

function pruneConflictDrafts(
	drafts: Readonly<Record<string, CachedConflictDraft>>,
	conflictedEntries: ReadonlyArray<WorkingCopyEntry>,
): Record<string, CachedConflictDraft> {
	if (conflictedEntries.length === 0) {
		return {};
	}
	const activeKeys = new Set(conflictedEntries.map(workingCopyEntryKey));
	const next: Record<string, CachedConflictDraft> = {};
	for (const [key, cached] of Object.entries(drafts)) {
		if (activeKeys.has(key)) {
			next[key] = cached;
		}
	}
	return next;
}

export function saveConflictDraftPatch(
	model: GraphViewModel,
	args: {
		readonly entryKey: string;
		readonly version: string;
		readonly draft: TextConflictDraft;
	},
) {
	return {
		conflictDraftsByKey: {
			...model.conflictDraftsByKey,
			[args.entryKey]: {
				version: args.version,
				draft: args.draft,
			},
		},
	};
}

export function syncConflictStateAfterLoad(
	model: GraphViewModel,
	workingCopy: WorkingCopyStatus,
	resolvedEntryKey: string | null,
	previousWorkingCopy: WorkingCopyStatus | null = null,
): {
	readonly conflictViewOpen: boolean;
	readonly conflictStepRevision: number;
	readonly selectedWorkingCopyEntryKey: string | null;
	readonly conflictDraftsByKey: Record<string, CachedConflictDraft>;
} {
	const conflicted = findConflictedEntries(workingCopy.entries);
	const conflictDraftsByKey = pruneConflictDrafts(
		model.conflictDraftsByKey,
		conflicted,
	);
	const hadActiveConflictedOperation =
		previousWorkingCopy !== null &&
		previousWorkingCopy.operation !== "none" &&
		findConflictedEntries(previousWorkingCopy.entries).length > 0;
	const sameOperation =
		previousWorkingCopy !== null &&
		previousWorkingCopy.operation === workingCopy.operation &&
		previousWorkingCopy.operationIdentity === workingCopy.operationIdentity;
	const conflictStepRevision =
		previousWorkingCopy !== null &&
		workingCopy.operation !== "none" &&
		hadActiveConflictedOperation &&
		!sameOperation &&
		conflicted.length > 0
			? model.conflictStepRevision + 1
			: model.conflictStepRevision;
	const watcherDetectedNewOperationConflicts =
		previousWorkingCopy !== null &&
		workingCopy.operation !== "none" &&
		conflicted.length > 0 &&
		(!hadActiveConflictedOperation || !sameOperation);
	const shouldOpen =
		model.conflictViewOpen ||
		model.openConflictViewOnReload ||
		watcherDetectedNewOperationConflicts;
	if (!shouldOpen || conflicted.length === 0) {
		return {
			conflictViewOpen: false,
			conflictStepRevision,
			selectedWorkingCopyEntryKey: resolvedEntryKey,
			conflictDraftsByKey,
		};
	}
	return {
		conflictViewOpen: true,
		conflictStepRevision,
		selectedWorkingCopyEntryKey: resolveActiveConflictEntryKey(
			conflicted,
			model.selectedWorkingCopyEntryKey,
		),
		conflictDraftsByKey,
	};
}

export function selectWorkingCopyEntryPatch(
	model: GraphViewModel,
	entryKey: string,
) {
	const entries = model.data?.workingCopy.entries ?? [];
	const selected = entries.find(
		(entry) => workingCopyEntryKey(entry) === entryKey,
	);
	const isConflicted =
		selected !== undefined &&
		(selected.conflicted || selected.changeType === "conflicted");
	return {
		selectedWorkingCopyEntryKey: entryKey,
		reviewOpen: !isConflicted,
		conflictViewOpen: isConflicted ? true : model.conflictViewOpen,
	};
}

export function openConflictViewPatch(model: GraphViewModel) {
	const entries = model.data?.workingCopy.entries ?? [];
	const conflicted = findConflictedEntries(entries);
	const activeKey = resolveActiveConflictEntryKey(
		conflicted,
		model.selectedWorkingCopyEntryKey,
	);
	if (activeKey === null) {
		return null;
	}
	return {
		selectedRowId: WORKING_COPY_ROW_ID,
		reviewOpen: false,
		selectedCommitHash: null,
		selectedWorkingCopyEntryKey: activeKey,
		conflictViewOpen: true,
		openOverflowRowId: null,
		hoverOverflowRowId: null,
		suppressedHoverOverflowRowId: null,
	};
}
