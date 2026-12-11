import type { OperationStateValue } from "../components";
import { readOperationGate } from "../components";
import type { WorkingCopyEntry, WorkingCopyStatus } from "../ipc/bindings";
import { DiscardUnstagedChanges } from "./working-copy-commands";
import {
	isDiscardableUnstagedEntry,
	workingCopyEntryKey,
} from "./working-copy-node";
import type {
	DiscardTargetItem,
	PendingDiscard,
	PendingDiscardMode,
	WorkingCopyPanelModel,
} from "./working-copy-panel-model";

export function isPanelBusy(
	operations: OperationStateValue,
	repositoryId: string,
	discarding: boolean,
): boolean {
	return discarding || readOperationGate(operations, repositoryId).busy;
}

export function canStashWorkingCopy(
	operations: OperationStateValue,
	repositoryId: string,
	discarding: boolean,
	status: WorkingCopyStatus,
): boolean {
	return (
		!isPanelBusy(operations, repositoryId, discarding) &&
		status.changedFileCount > 0 &&
		status.entries.length > 0
	);
}

function toDiscardTargetItem(entry: WorkingCopyEntry): DiscardTargetItem {
	return {
		path: entry.path,
		pathBytes: [...entry.pathBytes],
		kind: entry.changeType === "untracked" ? "untracked" : "tracked",
	};
}

function buildPendingDiscard(
	mode: PendingDiscardMode,
	entries: ReadonlyArray<WorkingCopyEntry>,
	selectedKeys: ReadonlyArray<string>,
	singleEntryKey?: string,
): PendingDiscard | null {
	if (mode === "single") {
		const match = entries.find(
			(entry) =>
				isDiscardableUnstagedEntry(entry) &&
				workingCopyEntryKey(entry) === singleEntryKey,
		);
		return match === undefined
			? null
			: {
					mode: "single",
					targets: [toDiscardTargetItem(match)],
					hasConflictedExcluded: false,
				};
	}
	if (mode === "selected") {
		const selectedSet = new Set(selectedKeys);
		const targets = entries
			.filter(
				(entry) =>
					isDiscardableUnstagedEntry(entry) &&
					selectedSet.has(workingCopyEntryKey(entry)),
			)
			.map(toDiscardTargetItem);
		return targets.length === 0
			? null
			: { mode: "selected", targets, hasConflictedExcluded: false };
	}
	const targets = entries
		.filter(isDiscardableUnstagedEntry)
		.map(toDiscardTargetItem);
	if (targets.length === 0) {
		return null;
	}
	const hasConflictedExcluded = entries.some(
		(entry) =>
			entry.side === "unstaged" &&
			(entry.conflicted || entry.changeType === "conflicted"),
	);
	return { mode: "all", targets, hasConflictedExcluded };
}

export function toggleDiscardSelectionKeys(
	entries: ReadonlyArray<WorkingCopyEntry>,
	selectedForDiscardKeys: ReadonlyArray<string>,
	entryKey: string,
): Array<string> | null {
	const isDiscardable = entries.some(
		(entry) =>
			isDiscardableUnstagedEntry(entry) &&
			workingCopyEntryKey(entry) === entryKey,
	);
	if (!isDiscardable) {
		return null;
	}
	return selectedForDiscardKeys.includes(entryKey)
		? selectedForDiscardKeys.filter((key) => key !== entryKey)
		: [...selectedForDiscardKeys, entryKey];
}

export function planRequestedDiscard(
	mode: PendingDiscardMode,
	operations: OperationStateValue,
	props: {
		readonly repositoryId: string;
		readonly status: { readonly entries: ReadonlyArray<WorkingCopyEntry> };
	},
	model: Pick<WorkingCopyPanelModel, "selectedForDiscardKeys" | "discarding">,
	singleEntryKey?: string,
): PendingDiscard | null {
	if (isPanelBusy(operations, props.repositoryId, model.discarding)) {
		return null;
	}
	return buildPendingDiscard(
		mode,
		props.status.entries,
		model.selectedForDiscardKeys,
		singleEntryKey,
	);
}

export function planConfirmedDiscardCommand(
	operations: OperationStateValue,
	repositoryId: string,
	model: WorkingCopyPanelModel,
) {
	if (
		model.pendingDiscard === null ||
		isPanelBusy(operations, repositoryId, model.discarding)
	) {
		return null;
	}
	return DiscardUnstagedChanges.make({
		repositoryId,
		targets: model.pendingDiscard.targets,
	});
}
