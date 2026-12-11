import { Schema } from "effect";
import { Command } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { WorkingCopyStatusSchema } from "./working-copy-ipc-schemas";
import {
	WORKING_COPY_SECTION_PAGE_SIZE,
	WorkingCopyPanelEvents,
	WorkingCopyPanelMessage,
	WorkingCopyPanelModel,
} from "./working-copy-panel-model";
import {
	renderWorkingCopyPanel,
	revealedStagedEntryRef,
	revealedUnstagedEntryRef,
} from "./working-copy-panel-view";

function assertNeverSection(value: never): never {
	throw new Error(`Unexpected working-copy section: ${JSON.stringify(value)}`);
}

export const WorkingCopyPanel = Html.component({
	name: "WorkingCopyPanel",
	props: Schema.Struct({
		repositoryId: Schema.String,
		status: WorkingCopyStatusSchema,
		selectedEntryKey: Schema.NullOr(Schema.String),
	}),
	model: WorkingCopyPanelModel,
	message: WorkingCopyPanelMessage,
	events: WorkingCopyPanelEvents,
}).make({
	init: () => ({
		unstagedLimit: WORKING_COPY_SECTION_PAGE_SIZE,
		stagedLimit: WORKING_COPY_SECTION_PAGE_SIZE,
		focusSection: null,
		focusIndex: null,
	}),
	update: {
		ClickedEntry: ($, { entryKey }) =>
			$.evolve({ focusSection: null, focusIndex: null }).emit(
				WorkingCopyPanelEvents.SelectedEntry({ entryKey }),
			),
		ClickedShowMore: ($, { section }) => {
			switch (section) {
				case "unstaged": {
					const previousLimit = $.model.unstagedLimit;
					return $.evolve({
						unstagedLimit: previousLimit + WORKING_COPY_SECTION_PAGE_SIZE,
						focusSection: "unstaged",
						focusIndex: previousLimit,
					}).run(
						HtmlCommand.Focus.make({
							ref: revealedUnstagedEntryRef,
							options: { preventScroll: false },
						}).pipe(Command.asNoop),
					);
				}
				case "staged": {
					const previousLimit = $.model.stagedLimit;
					return $.evolve({
						stagedLimit: previousLimit + WORKING_COPY_SECTION_PAGE_SIZE,
						focusSection: "staged",
						focusIndex: previousLimit,
					}).run(
						HtmlCommand.Focus.make({
							ref: revealedStagedEntryRef,
							options: { preventScroll: false },
						}).pipe(Command.asNoop),
					);
				}
				default: {
					return assertNeverSection(section);
				}
			}
		},
		ClickedClose: ($) => $.emit(WorkingCopyPanelEvents.RequestedClose()),
	},
	view: (h, model) =>
		renderWorkingCopyPanel(h, h.props.status, h.props.selectedEntryKey, model),
});
