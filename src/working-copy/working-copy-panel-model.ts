import { Schema } from "effect";
import { UiSchema } from "effect/ui";

export const WORKING_COPY_SECTION_PAGE_SIZE = 200;

export const WorkingCopySectionId = Schema.Literals(["unstaged", "staged"]);
export type WorkingCopySectionId = typeof WorkingCopySectionId.Type;

export const WorkingCopyPanelModel = Schema.Struct({
	unstagedLimit: Schema.Finite,
	stagedLimit: Schema.Finite,
	focusSection: Schema.NullOr(WorkingCopySectionId),
	focusIndex: Schema.NullOr(Schema.Finite),
});
export type WorkingCopyPanelModel = typeof WorkingCopyPanelModel.Type;

export const WorkingCopyPanelMessage = UiSchema.TaggedEnum({
	ClickedEntry: { entryKey: Schema.String },
	ClickedShowMore: { section: WorkingCopySectionId },
	ClickedClose: {},
});
export type WorkingCopyPanelMessage = typeof WorkingCopyPanelMessage.Type;

export const WorkingCopyPanelEvents = UiSchema.TaggedEnum({
	SelectedEntry: { entryKey: Schema.String },
	RequestedClose: {},
});
export type WorkingCopyPanelEvents = typeof WorkingCopyPanelEvents.Type;
