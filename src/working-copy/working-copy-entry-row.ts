import type { Html } from "effect/ui/html";
import { type OperationGate, renderSplitFilePath } from "../components";
import type { WorkingCopyEntry } from "../ipc/bindings";
import {
	describeWorkingCopyChangeType,
	isDiscardableUnstagedEntry,
	workingCopyEntryKey,
} from "./working-copy-node";
import { WorkingCopyPanelMessage } from "./working-copy-panel-model";

function formatDiffTitle(path: string, oldPath: string | null): string {
	return oldPath !== null && oldPath !== path
		? `${oldPath} \u2192 ${path}`
		: path;
}

function renderEntryButton(
	h: Html.H<WorkingCopyPanelMessage>,
	entry: WorkingCopyEntry,
	key: string,
	selectedKey: string | null,
	focusRef: ReturnType<typeof Html.ref<"button">> | null,
) {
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

	return buttonWithRef.children(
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
	);
}

function busyTitle(gate: OperationGate): string | undefined {
	if (!gate.busy) {
		return undefined;
	}
	return gate.operation !== null && gate.operation.trim().length > 0
		? `Waiting for ${gate.operation}`
		: "Waiting for running git operation";
}

export function renderWorkingCopyEntryRow(
	h: Html.H<WorkingCopyPanelMessage>,
	entry: WorkingCopyEntry,
	selectedKey: string | null,
	focusRef: ReturnType<typeof Html.ref<"button">> | null,
	selectedForDiscard: ReadonlySet<string>,
	gate: OperationGate,
	busy: boolean,
) {
	const key = workingCopyEntryKey(entry);
	const fileButton = renderEntryButton(h, entry, key, selectedKey, focusRef);
	const isUnstaged = entry.side === "unstaged";
	const disabledTitle = busyTitle(gate);
	const stageActionButton = h.button
		.attr("type", "button")
		.class("shell-button", "shell-button-ghost", "working-copy-row-action")
		.disabled(busy)
		.attrs({
			"aria-label": isUnstaged
				? `Stage ${entry.path}`
				: `Unstage ${entry.path}`,
			"data-action": isUnstaged ? "stage-file" : "unstage-file",
			...(disabledTitle ? { title: disabledTitle } : {}),
		})
		.on(
			"click",
			isUnstaged
				? WorkingCopyPanelMessage.ClickedStageFile({
						pathBytes: entry.pathBytes,
						oldPathBytes:
							entry.changeType === "renamed" ? entry.oldPathBytes : null,
					})
				: WorkingCopyPanelMessage.ClickedUnstageFile({
						pathBytes: entry.pathBytes,
						oldPathBytes:
							entry.changeType === "renamed" ? entry.oldPathBytes : null,
					}),
		)
		.children(isUnstaged ? "Stage" : "Unstage");

	if (!isDiscardableUnstagedEntry(entry)) {
		return h.li
			.key(key)
			.class("working-copy-file-item")
			.children(fileButton, stageActionButton);
	}

	const isChecked = selectedForDiscard.has(key);
	return h.li
		.key(key)
		.class("working-copy-file-item", "working-copy-file-item-unstaged")
		.children(
			h.input
				.class("working-copy-file-checkbox")
				.attrs({
					type: "checkbox",
					"aria-label": `Select ${entry.path} for discard`,
				})
				.checked(isChecked)
				.disabled(busy)
				.on("change", () =>
					WorkingCopyPanelMessage.ToggledDiscardSelection({ entryKey: key }),
				),
			fileButton,
			stageActionButton,
			h.button
				.attr("type", "button")
				.class("working-copy-file-discard")
				.attrs({
					"aria-label": `Discard ${entry.path}`,
					title: "Discard unstaged changes",
				})
				.disabled(busy)
				.on("click", () =>
					WorkingCopyPanelMessage.RequestedDiscardSingle({ entryKey: key }),
				)
				.children("Discard"),
		);
}
