import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
	renderCommandErrorNotice,
	renderLoadingSkeleton,
	renderSplitFilePath,
} from "../components";
import type { RepositoryOperation, WorkingCopyEntry } from "../ipc/bindings";
import { workingCopyEntryKey } from "../working-copy";
import { renderThreePaneConflictBody } from "./conflict-three-pane-view";
import {
	ConflictViewMessage,
	type ConflictViewModel,
} from "./conflict-view-model";
import { renderWholeFileConflictView } from "./conflict-whole-file-view";

function assertNeverOperation(value: never): never {
	throw new Error(`Unexpected repository operation: ${JSON.stringify(value)}`);
}

function formatOperationBadge(operation: RepositoryOperation): string | null {
	switch (operation) {
		case "merge": {
			return "Merge";
		}
		case "rebase": {
			return "Rebase";
		}
		case "cherryPick": {
			return "Cherry-pick";
		}
		case "none": {
			return null;
		}
		default: {
			return assertNeverOperation(operation);
		}
	}
}

function renderFilesSidebar(
	h: Html.H<ConflictViewMessage>,
	conflictedEntries: ReadonlyArray<WorkingCopyEntry>,
	activeKey: string | null,
) {
	return h.aside
		.class("conflict-files-sidebar")
		.attrs({ "aria-label": "Conflicted files" })
		.children(
			h.div
				.class("conflict-sidebar-header")
				.children(
					h.span.class("conflict-sidebar-title").children("Conflicts"),
					h.span
						.class("working-copy-section-count")
						.children(String(conflictedEntries.length)),
				),
			h.ul.class("conflict-files-list").children(
				conflictedEntries.map((entry) => {
					const key = workingCopyEntryKey(entry);
					const isSelected = key === activeKey;
					return h.li
						.key(key)
						.class("conflict-file-item")
						.children(
							h.button
								.attr("type", "button")
								.class(
									"conflict-file-button",
									...(isSelected ? ["conflict-file-button-selected"] : []),
								)
								.attrs({
									"aria-pressed": `${isSelected}`,
									"data-conflict-path": entry.path,
									title: entry.path,
								})
								.on("click", () =>
									ConflictViewMessage.ClickedFile({ entryKey: key }),
								)
								.children(
									h.span
										.class("file-status-badge", "file-status-conflicted")
										.attrs({ "aria-hidden": "true" })
										.children("!"),
									h.span
										.class("conflict-file-path")
										.children(
											...renderSplitFilePath(h, entry.path, entry.oldPath),
										),
								),
						);
				}),
			),
		);
}

function renderToolbar(
	h: Html.H<ConflictViewMessage>,
	activeEntry: WorkingCopyEntry | null,
	model: ConflictViewModel,
	busy: boolean,
) {
	const opBadge =
		model.conflictFile !== null
			? formatOperationBadge(model.conflictFile.operation)
			: null;
	const showMarkResolved =
		model.phase === "ready" &&
		model.conflictFile !== null &&
		model.conflictFile.content.kind === "text";

	return h.div.class("conflict-toolbar").children(
		h.div.class("conflict-toolbar-title").children(
			activeEntry !== null
				? h.span
						.class("conflict-toolbar-path")
						.attrs({ title: activeEntry.path })
						.children(
							...renderSplitFilePath(h, activeEntry.path, activeEntry.oldPath),
						)
				: h.span
						.class("conflict-toolbar-empty")
						.children("No conflicted file selected"),
			opBadge !== null
				? h.span.class("conflict-operation-chip").children(opBadge)
				: View.text(""),
		),
		h.div.class("conflict-toolbar-actions").children(
			showMarkResolved
				? h.button
						.attr("type", "button")
						.class("shell-button", "shell-button-primary")
						.disabled(busy)
						.on("click", ConflictViewMessage.ClickedMarkResolved())
						.children(model.resolving ? "Saving\u2026" : "Mark resolved")
				: View.text(""),
			h.button
				.attr("type", "button")
				.class("shell-button", "shell-button-ghost")
				.on("click", ConflictViewMessage.ClickedBackToGraph())
				.children("Back to graph"),
		),
	);
}

function renderBody(
	h: Html.H<ConflictViewMessage>,
	activeEntry: WorkingCopyEntry | null,
	model: ConflictViewModel,
	overrideIncomingLabel: string | null,
	busy: boolean,
) {
	if (model.phase === "loading") {
		return renderLoadingSkeleton(h, {
			className: "conflict-loading",
			labelClassName: "conflict-loading-label",
			statusText: `Loading conflict for ${activeEntry?.path ?? "file"}\u2026`,
			barWidths: [56, 72, 60],
		});
	}
	if (model.phase === "error" && model.loadError !== null) {
		return h.div.class("conflict-load-error").children(
			renderCommandErrorNotice(h, {
				action: "Load conflict",
				error: model.loadError,
				retry: {
					label: "Retry",
					onRetry: ConflictViewMessage.RequestedRetryLoad(),
				},
			}),
		);
	}
	const file = model.conflictFile;
	if (file === null) {
		return h.div
			.class("diff-empty-notice")
			.children("Select a conflicted file to resolve.");
	}
	if (file.content.kind === "text") {
		if (model.draft === null) {
			return View.text("");
		}
		return renderThreePaneConflictBody(h, {
			labels: file.labels,
			overrideIncomingLabel,
			segments: file.content.segments,
			conflictCount: file.content.conflictCount,
			draft: model.draft,
			expandedContextSegments: model.expandedContextSegments,
			busy,
		});
	}
	return renderWholeFileConflictView(h, {
		path: file.path,
		labels: file.labels,
		overrideIncomingLabel,
		content: file.content,
		pendingDeleteConfirmation: model.pendingDeleteConfirmation,
		busy,
	});
}

export function renderConflictView(
	h: Html.H<ConflictViewMessage>,
	options: {
		readonly conflictedEntries: ReadonlyArray<WorkingCopyEntry>;
		readonly activeEntry: WorkingCopyEntry | null;
		readonly model: ConflictViewModel;
		readonly overrideIncomingLabel: string | null;
		readonly busy: boolean;
	},
) {
	const activeKey =
		options.activeEntry !== null
			? workingCopyEntryKey(options.activeEntry)
			: null;

	return h.section
		.class("conflict-workspace")
		.attrs({
			"aria-label": "Conflict resolution",
			"data-panel": "conflict-view",
		})
		.children(
			renderFilesSidebar(h, options.conflictedEntries, activeKey),
			h.div.class("conflict-main").children(
				renderToolbar(h, options.activeEntry, options.model, options.busy),
				options.model.resolveError !== null
					? h.div.class("conflict-resolve-error").children(
							renderCommandErrorNotice(h, {
								action: "Resolve conflict",
								error: options.model.resolveError,
								onDismiss: ConflictViewMessage.DismissedResolveError(),
							}),
						)
					: View.text(""),
				renderBody(
					h,
					options.activeEntry,
					options.model,
					options.overrideIncomingLabel,
					options.busy,
				),
			),
		);
}
