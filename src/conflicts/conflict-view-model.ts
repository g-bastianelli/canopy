import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import type {
	ConflictFile,
	ConflictResolution,
	WorkingCopyEntry,
} from "../ipc/bindings";
import { CommandErrorSchema, isRecord } from "../ipc/command-error";
import { workingCopyEntryKey } from "../working-copy";
import {
	BlockChoice,
	type CachedConflictDraft,
	createInitialTextDraft,
	type TextConflictDraft,
	TextConflictDraftSchema,
} from "./conflict-resolution-state";
import {
	ConflictFileSchema,
	ResolveConflictResultSchema,
} from "./conflicts-ipc-schemas";

const ConflictViewPhase = Schema.Literals(["loading", "ready", "error"]);

function isConflictResolution(value: unknown): value is ConflictResolution {
	if (!isRecord(value) || typeof value["kind"] !== "string") {
		return false;
	}
	switch (value["kind"]) {
		case "text": {
			return typeof value["content"] === "string";
		}
		case "keepCurrent":
		case "keepIncoming":
		case "deleteFile": {
			return true;
		}
		default: {
			return false;
		}
	}
}

export const ConflictResolutionSchema =
	Schema.declare<ConflictResolution>(isConflictResolution);

export const ConflictViewModel = Schema.Struct({
	phase: ConflictViewPhase,
	conflictFile: Schema.NullOr(ConflictFileSchema),
	loadError: Schema.NullOr(CommandErrorSchema),
	resolveError: Schema.NullOr(CommandErrorSchema),
	draft: Schema.NullOr(TextConflictDraftSchema),
	expandedContextSegments: Schema.Record(Schema.String, Schema.Boolean),
	pendingDeleteConfirmation: Schema.Boolean,
	resolving: Schema.Boolean,
	loadGeneration: Schema.Finite,
});
export type ConflictViewModel = typeof ConflictViewModel.Type;

export const ConflictViewMessage = UiSchema.TaggedEnum({
	RequestedRetryLoad: {},
	SucceededLoad: { file: ConflictFileSchema, generation: Schema.Finite },
	FailedLoad: { error: CommandErrorSchema, generation: Schema.Finite },
	ClickedFile: { entryKey: Schema.String },
	ClickedBackToGraph: {},
	ChoseBlockResolution: {
		blockIndex: Schema.Finite,
		choice: BlockChoice,
	},
	EditedBlockResult: {
		blockIndex: Schema.Finite,
		text: Schema.String,
	},
	ResetBlockResolution: { blockIndex: Schema.Finite },
	EditedContextSegment: {
		segmentIndex: Schema.Finite,
		text: Schema.String,
	},
	ExpandedContextSegment: { segmentIndex: Schema.Finite },
	ClickedMarkResolved: {},
	ClickedWholeFileResolution: { resolution: ConflictResolutionSchema },
	RequestedDeleteConfirmation: {},
	CancelledDeleteConfirmation: {},
	ConfirmedDeleteFile: {},
	SucceededResolve: { result: ResolveConflictResultSchema },
	FailedResolve: { error: CommandErrorSchema },
	DismissedResolveError: {},
});
export type ConflictViewMessage = typeof ConflictViewMessage.Type;

export const ConflictViewEvents = UiSchema.TaggedEnum({
	SelectedFile: { entryKey: Schema.String },
	RequestedClose: {},
	DraftChanged: {
		entryKey: Schema.String,
		version: Schema.String,
		draft: TextConflictDraftSchema,
	},
	ResolvedFile: {
		path: Schema.String,
		remainingConflictCount: Schema.Finite,
	},
});
export type ConflictViewEvents = typeof ConflictViewEvents.Type;

export function createInitialConflictModel(
	hasActiveEntry: boolean,
): ConflictViewModel {
	return {
		phase: hasActiveEntry ? "loading" : "ready",
		conflictFile: null,
		loadError: null,
		resolveError: null,
		draft: null,
		expandedContextSegments: {},
		pendingDeleteConfirmation: false,
		resolving: false,
		loadGeneration: 1,
	};
}

export function findActiveConflictedEntry(
	entries: ReadonlyArray<WorkingCopyEntry>,
	selectedEntryKey: string | null,
): WorkingCopyEntry | null {
	if (selectedEntryKey !== null) {
		const exact = entries.find(
			(entry) => workingCopyEntryKey(entry) === selectedEntryKey,
		);
		if (exact !== undefined) {
			return exact;
		}
	}
	return entries[0] ?? null;
}

export function createDraftForConflictFile(
	file: ConflictFile,
	savedDraft: CachedConflictDraft | null,
) {
	if (file.content.kind !== "text") {
		return null;
	}
	if (
		savedDraft !== null &&
		savedDraft.version === file.version &&
		savedDraft.draft.conflictCount === file.content.conflictCount
	) {
		return savedDraft.draft;
	}
	return createInitialTextDraft(file.content.conflictCount);
}

export function draftChangeEventIfActive(
	file: ConflictFile,
	entries: ReadonlyArray<WorkingCopyEntry>,
	selectedEntryKey: string | null,
	nextDraft: TextConflictDraft,
) {
	const entry = findActiveConflictedEntry(entries, selectedEntryKey);
	return entry !== null
		? ConflictViewEvents.DraftChanged({
				entryKey: workingCopyEntryKey(entry),
				version: file.version,
				draft: nextDraft,
			})
		: null;
}
