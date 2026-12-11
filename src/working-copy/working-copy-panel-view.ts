import { View } from "effect/ui";
import { Html } from "effect/ui/html";
import { renderCloseIcon, renderSplitFilePath } from "../components";
import type { WorkingCopyEntry, WorkingCopyStatus } from "../ipc/bindings";
import {
	describeWorkingCopyChangeType,
	partitionWorkingCopyEntries,
	workingCopyEntryKey,
} from "./working-copy-node";
import {
	type WorkingCopyPanelModel,
	type WorkingCopySectionId,
	WorkingCopyPanelMessage,
} from "./working-copy-panel-model";

export const revealedUnstagedEntryRef = Html.ref(
	"RevealedUnstagedEntry",
	"button",
);
export const revealedStagedEntryRef = Html.ref("RevealedStagedEntry", "button");

function formatFileCountSummary(count: number): string {
	return count === 1 ? "1 changed file" : `${count} changed files`;
}

function formatDiffTitle(path: string, oldPath: string | null): string {
	return oldPath !== null && oldPath !== path
		? `${oldPath} \u2192 ${path}`
		: path;
}

function renderPanelHeader(
	h: Html.H<WorkingCopyPanelMessage>,
	changedFileCount: number,
) {
	return h.div
		.class("working-copy-header")
		.children(
			h.div
				.class("working-copy-header-title")
				.children(
					h.span.class("working-copy-kicker").children("Working copy"),
					h.span
						.class("working-copy-count")
						.children(formatFileCountSummary(changedFileCount)),
				),
			h.button
				.attr("type", "button")
				.class("working-copy-close")
				.attrs({ "aria-label": "Close working copy", title: "Close detail" })
				.on("click", WorkingCopyPanelMessage.ClickedClose())
				.children(renderCloseIcon(h, 14)),
		);
}

function renderEntryRow(
	h: Html.H<WorkingCopyPanelMessage>,
	entry: WorkingCopyEntry,
	selectedKey: string | null,
	focusRef: ReturnType<typeof Html.ref<"button">> | null,
) {
	const key = workingCopyEntryKey(entry);
	const isSelected = key === selectedKey;
	const descriptor = describeWorkingCopyChangeType(
		entry.conflicted ? "conflicted" : entry.changeType,
	);
	const displayPath = formatDiffTitle(entry.path, entry.oldPath);
	const labelText = entry.conflicted ? "Conflicted" : descriptor.label;

	const baseButton = h.button
		.attr("type", "button")
		.class(
			"working-copy-file-button",
			...(isSelected ? ["working-copy-file-button-selected"] : []),
		)
		.attrs({
			"aria-pressed": `${isSelected}`,
			"data-file-path": entry.path,
			"data-change-type": entry.changeType,
			"data-side": entry.side,
			...(entry.conflicted ? { "data-conflicted": "true" } : {}),
			title: `${displayPath} (${labelText})`,
		})
		.on("click", WorkingCopyPanelMessage.ClickedEntry({ entryKey: key }));
	const buttonWithRef =
		focusRef !== null ? baseButton.ref(focusRef) : baseButton;

	return h.li
		.key(key)
		.class("working-copy-file-item")
		.children(
			buttonWithRef.children(
				h.span
					.class("file-status-badge", descriptor.badgeClass)
					.attrs({
						"aria-label": descriptor.label,
						title: descriptor.label,
					})
					.children(descriptor.code),
				h.span
					.class("working-copy-file-path")
					.children(...renderSplitFilePath(h, entry.path, entry.oldPath)),
				h.span
					.class(
						entry.conflicted
							? "working-copy-conflicted-chip"
							: "working-copy-change-label",
					)
					.children(labelText),
			),
		);
}

function renderChangeSection(
	h: Html.H<WorkingCopyPanelMessage>,
	options: {
		readonly title: string;
		readonly sectionId: WorkingCopySectionId;
		readonly emptyMessage: string;
		readonly entries: ReadonlyArray<WorkingCopyEntry>;
		readonly visibleLimit: number;
		readonly selectedKey: string | null;
		readonly focusIndex: number | null;
		readonly focusRef: ReturnType<typeof Html.ref<"button">>;
	},
) {
	const selectedIndex =
		options.selectedKey !== null
			? options.entries.findIndex(
					(entry) => workingCopyEntryKey(entry) === options.selectedKey,
				)
			: -1;
	const effectiveLimit =
		selectedIndex >= options.visibleLimit
			? selectedIndex + 1
			: options.visibleLimit;
	const visibleEntries = options.entries.slice(0, effectiveLimit);
	const remainingCount = options.entries.length - visibleEntries.length;

	return h.section
		.class("working-copy-section")
		.attrs({
			"aria-label": options.title,
			"data-section": options.sectionId,
		})
		.children(
			h.div
				.class("working-copy-section-header")
				.children(
					h.span.class("working-copy-section-title").children(options.title),
					h.span
						.class("working-copy-section-count")
						.children(String(options.entries.length)),
				),
			options.entries.length === 0
				? h.p.class("working-copy-files-empty").children(options.emptyMessage)
				: h.ul
						.class("working-copy-files-list")
						.children(
							visibleEntries.map((entry, idx) =>
								renderEntryRow(
									h,
									entry,
									options.selectedKey,
									options.focusIndex === idx ? options.focusRef : null,
								),
							),
						),
			remainingCount > 0
				? h.button
						.attr("type", "button")
						.class(
							"shell-button",
							"shell-button-secondary",
							"working-copy-show-more",
						)
						.on(
							"click",
							WorkingCopyPanelMessage.ClickedShowMore({
								section: options.sectionId,
							}),
						)
						.children(`Show more (${remainingCount} remaining)`)
				: View.text(""),
		);
}

export function renderWorkingCopyPanel(
	h: Html.H<WorkingCopyPanelMessage>,
	status: WorkingCopyStatus,
	selectedEntryKey: string | null,
	model: WorkingCopyPanelModel,
): View.Content<WorkingCopyPanelMessage> {
	const { unstaged, staged } = partitionWorkingCopyEntries(status.entries);

	return h.aside
		.class("working-copy-panel")
		.attrs({
			"aria-label": "Working copy changes",
			"data-panel": "working-copy",
			"data-operation": status.operation,
		})
		.children(
			renderPanelHeader(h, status.changedFileCount),
			h.div.class("working-copy-body").children(
				renderChangeSection(h, {
					title: "Unstaged files",
					sectionId: "unstaged",
					emptyMessage: "No unstaged changes.",
					entries: unstaged,
					visibleLimit: model.unstagedLimit,
					selectedKey: selectedEntryKey,
					focusIndex:
						model.focusSection === "unstaged" ? model.focusIndex : null,
					focusRef: revealedUnstagedEntryRef,
				}),
				renderChangeSection(h, {
					title: "Staged files",
					sectionId: "staged",
					emptyMessage: "No staged changes.",
					entries: staged,
					visibleLimit: model.stagedLimit,
					selectedKey: selectedEntryKey,
					focusIndex: model.focusSection === "staged" ? model.focusIndex : null,
					focusRef: revealedStagedEntryRef,
				}),
			),
		);
}
