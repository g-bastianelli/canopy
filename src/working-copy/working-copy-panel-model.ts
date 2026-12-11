import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { CommandErrorSchema } from "../ipc/command-error";
import { DiscardUnstagedResultSchema } from "./working-copy-ipc-schemas";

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

export const WorkingCopyPanelModel = Schema.Struct({
	unstagedLimit: Schema.Finite,
	stagedLimit: Schema.Finite,
	focusSection: Schema.NullOr(WorkingCopySectionId),
	focusIndex: Schema.NullOr(Schema.Finite),
	selectedForDiscardKeys: Schema.Array(Schema.String),
	pendingDiscard: Schema.NullOr(PendingDiscardSchema),
	discarding: Schema.Boolean,
	discardError: Schema.NullOr(CommandErrorSchema),
});
export type WorkingCopyPanelModel = typeof WorkingCopyPanelModel.Type;

export const WorkingCopyPanelMessage = UiSchema.TaggedEnum({
	ClickedEntry: { entryKey: Schema.String },
	ClickedShowMore: { section: WorkingCopySectionId },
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
});
export type WorkingCopyPanelMessage = typeof WorkingCopyPanelMessage.Type;

export const WorkingCopyPanelEvents = UiSchema.TaggedEnum({
	SelectedEntry: { entryKey: Schema.String },
	RequestedClose: {},
	DialogOpenChanged: { open: Schema.Boolean },
	Committed: { hash: Schema.String, amended: Schema.Boolean },
	RequestedReload: {},
});
export type WorkingCopyPanelEvents = typeof WorkingCopyPanelEvents.Type;
