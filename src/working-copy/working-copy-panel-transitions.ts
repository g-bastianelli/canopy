import { Effect, Queue, Schema, Stream } from "effect";
import { Command, Mount } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { ObserveDiffViewport } from "../commit-detail";
import type { OperationStateValue } from "../components";
import type { WorkingCopyEntry } from "../ipc/bindings";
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
	type WorkingCopyPanelModel,
	type WorkingCopySectionId,
	WORKING_COPY_SECTION_PAGE_SIZE,
	WorkingCopyPanelMessage,
	beginEntryDiffLoad,
	clearEntryDiffModel,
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
					initial.model.diffGeneration,
				)
			: null;
	return { model: initial.model, cmd };
}

function assertNeverSection(value: never): never {
	throw new Error(`Unexpected working-copy section: ${JSON.stringify(value)}`);
}

export function planShowMoreTransition(
	model: WorkingCopyPanelModel,
	section: WorkingCopySectionId,
) {
	switch (section) {
		case "unstaged": {
			const previousLimit = model.unstagedLimit;
			return {
				patch: {
					unstagedLimit: previousLimit + WORKING_COPY_SECTION_PAGE_SIZE,
					focusSection: "unstaged" as const,
					focusIndex: previousLimit,
				},
				cmd: HtmlCommand.Focus.make({
					ref: revealedUnstagedEntryRef,
					options: { preventScroll: false },
				}).pipe(Command.asNoop),
			};
		}
		case "staged": {
			const previousLimit = model.stagedLimit;
			return {
				patch: {
					stagedLimit: previousLimit + WORKING_COPY_SECTION_PAGE_SIZE,
					focusSection: "staged" as const,
					focusIndex: previousLimit,
				},
				cmd: HtmlCommand.Focus.make({
					ref: revealedStagedEntryRef,
					options: { preventScroll: false },
				}).pipe(Command.asNoop),
			};
		}
		default: {
			return assertNeverSection(section);
		}
	}
}

export function planEntryClickTransition(
	model: WorkingCopyPanelModel,
	repositoryId: string,
	entries: ReadonlyArray<WorkingCopyEntry>,
	entryKey: string,
) {
	const entry = findWorkingCopyEntry(entries, entryKey);
	if (entry === null) {
		return null;
	}
	const next = beginEntryDiffLoad(model, entryKey, false);
	return {
		model: { ...next.model, mutationError: null },
		cmd: makeLoadDiffCommand(repositoryId, entryKey, entry, next.generation),
	};
}

export function planRetryDiffTransition(
	model: WorkingCopyPanelModel,
	repositoryId: string,
	entries: ReadonlyArray<WorkingCopyEntry>,
	entryKey: string | null,
) {
	const entry = findWorkingCopyEntry(entries, entryKey);
	if (entryKey === null || entry === null) {
		return null;
	}
	const next = beginEntryDiffLoad(model, entryKey, false);
	return {
		model: next.model,
		cmd: makeLoadDiffCommand(repositoryId, entryKey, entry, next.generation),
	};
}

export function planFileMutationCommand(
	side: WorkingCopyEntry["side"],
	operations: OperationStateValue,
	repositoryId: string,
	discarding: boolean,
	pathBytes: ReadonlyArray<number>,
	oldPathBytes: ReadonlyArray<number> | null,
) {
	if (isPanelBusy(operations, repositoryId, discarding)) {
		return null;
	}
	return side === "unstaged"
		? StageWorkingCopyFile.make({ repositoryId, pathBytes, oldPathBytes })
		: UnstageWorkingCopyFile.make({ repositoryId, pathBytes, oldPathBytes });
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
			selectedEntryKey: Schema.NullOr(Schema.String),
			statusRevision: Schema.Finite,
		},
	},
	(_node: HTMLElement, initialArgs, changes) =>
		Stream.callback<{
			readonly selectedEntryKey: string | null;
			readonly statusRevision: number;
		}>(
			Effect.fnUntraced(function* (queue) {
				let lastEntryKey = initialArgs.selectedEntryKey;
				let lastStatusRevision = initialArgs.statusRevision;
				yield* Stream.runForEach(changes, (args) =>
					Effect.sync(() => {
						if (
							args.selectedEntryKey !== lastEntryKey ||
							args.statusRevision !== lastStatusRevision
						) {
							lastEntryKey = args.selectedEntryKey;
							lastStatusRevision = args.statusRevision;
							Queue.offerUnsafe(queue, args);
						}
					}),
				).pipe(Effect.forkScoped);
			}),
		),
);

export function planWorkingCopySyncTransition(
	model: WorkingCopyPanelModel,
	repositoryId: string,
	entries: ReadonlyArray<WorkingCopyEntry>,
	selectedEntryKey: string | null,
	statusRevision: number,
) {
	if (selectedEntryKey === null) {
		return {
			model: clearEntryDiffModel({
				...model,
				lastSeenStatusRevision: statusRevision,
			}),
			cmd: null,
		};
	}
	if (
		selectedEntryKey === model.loadedEntryKey &&
		statusRevision === model.lastSeenStatusRevision &&
		(model.diffPhase === "ready" || model.diffPhase === "loading")
	) {
		return { model, cmd: null };
	}
	const entry = findWorkingCopyEntry(entries, selectedEntryKey);
	if (entry === null) {
		return {
			model: clearEntryDiffModel({
				...model,
				lastSeenStatusRevision: statusRevision,
			}),
			cmd: null,
		};
	}
	const next = beginEntryDiffLoad(
		{ ...model, lastSeenStatusRevision: statusRevision },
		selectedEntryKey,
		true,
	);
	return {
		model: next.model,
		cmd: makeLoadDiffCommand(
			repositoryId,
			selectedEntryKey,
			entry,
			next.generation,
		),
	};
}

export function planLineMutationCommand(
	side: WorkingCopyEntry["side"],
	operations: OperationStateValue,
	repositoryId: string,
	entries: ReadonlyArray<WorkingCopyEntry>,
	selectedEntryKey: string | null,
	model: WorkingCopyPanelModel,
) {
	if (isPanelBusy(operations, repositoryId, model.discarding)) {
		return null;
	}
	const entry = findWorkingCopyEntry(entries, selectedEntryKey);
	const diff = model.diff;
	if (
		entry === null ||
		diff === null ||
		diff.side !== side ||
		!diff.canStageLines
	) {
		return null;
	}
	const selectedLines = selectedKeysToDiffLineRefs(
		model.selectedLineKeys,
		model.diffRows,
	);
	if (selectedLines.length === 0) {
		return null;
	}
	return side === "unstaged"
		? StageWorkingCopyLines.make({
				repositoryId,
				pathBytes: entry.pathBytes,
				selectedLines,
				expectedFingerprint: diff.diffFingerprint,
			})
		: UnstageWorkingCopyLines.make({
				repositoryId,
				pathBytes: entry.pathBytes,
				oldPathBytes:
					entry.changeType === "renamed" ? entry.oldPathBytes : null,
				selectedLines,
				expectedFingerprint: diff.diffFingerprint,
			});
}

export function buildWorkingCopyMounts(
	selectedEntryKey: string | null,
	statusRevision: number | undefined,
	diffScrollResetToken: number,
) {
	const syncMount = ObserveWorkingCopySync({
		selectedEntryKey,
		statusRevision: statusRevision ?? 0,
	}).pipe(
		Mount.map(({ selectedEntryKey: nextKey, statusRevision: nextRevision }) =>
			WorkingCopyPanelMessage.ObservedWorkingCopySync({
				selectedEntryKey: nextKey,
				statusRevision: nextRevision,
			}),
		),
	);
	const diffMount = ObserveDiffViewport({
		diffGeneration: diffScrollResetToken,
	}).pipe(
		Mount.map((height) =>
			WorkingCopyPanelMessage.ResizedDiffViewport({ height }),
		),
	);
	return { syncMount, diffMount };
}
