import { Schema } from "effect";
import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { renderDiffStatCounts, renderSplitFilePath } from "../components";
import type { FileChangeStatus, FileDiff } from "../ipc/bindings";
import {
	DIFF_ROW_HEIGHT,
	type DiffLineSelectionConfig,
	type DiffRow,
	diffLineKey,
	renderDiffRow,
} from "./diff-row-view";

export {
	DIFF_ROW_HEIGHT,
	type DiffLineSelectionConfig,
	type DiffRow,
	diffLineKey,
};
export const DEFAULT_DIFF_VIEWPORT_HEIGHT = 360;
const DIFF_OVERSCAN_ROWS = 12;

function isDiffRow(value: unknown): value is DiffRow {
	return (
		typeof value === "object" &&
		value !== null &&
		"kind" in value &&
		"key" in value &&
		(value.kind === "hunkHeader" || value.kind === "line")
	);
}

export const DiffRowSchema = Schema.declare<DiffRow>(isDiffRow);

function assertNeverStatus(value: never): never {
	throw new Error(`Unexpected file change status: ${JSON.stringify(value)}`);
}

export function describeFileStatus(status: FileChangeStatus): {
	readonly code: "A" | "M" | "D" | "R";
	readonly label: string;
	readonly badgeClass: string;
} {
	switch (status) {
		case "added": {
			return { code: "A", label: "Added", badgeClass: "file-status-added" };
		}
		case "modified": {
			return {
				code: "M",
				label: "Modified",
				badgeClass: "file-status-modified",
			};
		}
		case "deleted": {
			return {
				code: "D",
				label: "Deleted",
				badgeClass: "file-status-deleted",
			};
		}
		case "renamed": {
			return {
				code: "R",
				label: "Renamed",
				badgeClass: "file-status-renamed",
			};
		}
		default: {
			return assertNeverStatus(status);
		}
	}
}

export function flattenDiffRows(diff: FileDiff): ReadonlyArray<DiffRow> {
	if (diff.isBinary) {
		return [];
	}
	const rows: Array<DiffRow> = [];
	for (const [hunkIndex, hunk] of diff.hunks.entries()) {
		rows.push({
			kind: "hunkHeader",
			key: `h:${hunkIndex}`,
			hunkIndex,
			header: hunk.header,
		});
		for (const [lineIndex, line] of hunk.lines.entries()) {
			rows.push({
				kind: "line",
				key: `l:${hunkIndex}:${lineIndex}`,
				hunkIndex,
				lineIndex,
				line,
			});
		}
	}
	return rows;
}

export function computeDiffVisibleRange(
	totalRows: number,
	scrollTop: number,
	viewportHeight: number,
): {
	readonly startIndex: number;
	readonly endIndex: number;
	readonly totalHeight: number;
} {
	if (totalRows <= 0) {
		return { startIndex: 0, endIndex: 0, totalHeight: 0 };
	}
	const clampedTop = Math.max(0, scrollTop);
	const effectiveHeight =
		viewportHeight > 0 ? viewportHeight : DEFAULT_DIFF_VIEWPORT_HEIGHT;
	const firstVisible = Math.floor(clampedTop / DIFF_ROW_HEIGHT);
	const visibleCount = Math.ceil(effectiveHeight / DIFF_ROW_HEIGHT);
	const startIndex = Math.max(0, firstVisible - DIFF_OVERSCAN_ROWS);
	const endIndex = Math.min(
		totalRows,
		firstVisible + visibleCount + DIFF_OVERSCAN_ROWS,
	);
	return {
		startIndex,
		endIndex,
		totalHeight: totalRows * DIFF_ROW_HEIGHT,
	};
}

export function computeDiffGutterWidth(rows: ReadonlyArray<DiffRow>): string {
	let maxLine = 0;
	for (const row of rows) {
		if (row.kind !== "line") {
			continue;
		}
		if (row.line.oldLine !== null && row.line.oldLine > maxLine) {
			maxLine = row.line.oldLine;
		}
		if (row.line.newLine !== null && row.line.newLine > maxLine) {
			maxLine = row.line.newLine;
		}
	}
	if (maxLine < 1000) {
		return "34px";
	}
	const digits = String(maxLine).length;
	return `${digits + 1.5}ch`;
}

function formatEmptyTextNotice(diff: FileDiff): string {
	if (diff.status === "renamed" && diff.oldPath !== null) {
		return "File renamed with no content changes.";
	}
	if (
		diff.oldMode !== null &&
		diff.newMode !== null &&
		diff.oldMode !== diff.newMode
	) {
		return `Mode changed (${diff.oldMode} \u2192 ${diff.newMode}) with no content changes.`;
	}
	return "No line changes in this file.";
}

export function renderFileStatusBadge<Msg>(
	h: Html.H<Msg>,
	status: FileChangeStatus,
): View.Content<Msg> {
	const info = describeFileStatus(status);
	return h.span
		.class("file-status-badge", info.badgeClass)
		.attrs({
			title: info.label,
			"aria-label": info.label,
			"data-file-status": status,
		})
		.children(info.code);
}

export function formatDiffTitle(path: string, oldPath: string | null): string {
	return oldPath !== null && oldPath !== path
		? `${oldPath} \u2192 ${path}`
		: path;
}

export function renderDiffView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly diff: FileDiff;
		readonly rows: ReadonlyArray<DiffRow>;
		readonly gutterWidth: string;
		readonly scrollTop: number | undefined;
		readonly viewportHeight: number;
		readonly collapsed: boolean;
		readonly onToggle: Msg;
		readonly selection?: DiffLineSelectionConfig<Msg>;
		readonly headerActions?: View.Content<Msg>;
		readonly noticeBanner?: View.Content<Msg>;
		readonly emptyNoticeOverride?: string;
	},
): View.Content<Msg> {
	const { diff, rows, scrollTop, viewportHeight } = options;
	const title = formatDiffTitle(diff.path, diff.oldPath);
	const showModes =
		diff.oldMode !== null &&
		diff.newMode !== null &&
		diff.oldMode !== diff.newMode;
	const range = computeDiffVisibleRange(
		rows.length,
		scrollTop ?? 0,
		viewportHeight,
	);
	return h.section
		.class("diff-viewer")
		.attrs({ "aria-label": `Diff for ${diff.path}` })
		.children(
			h.div.class("diff-viewer-header").children(
				h.button
					.attr("type", "button")
					.class("diff-file-toggle")
					.attrs({
						"aria-expanded": options.collapsed ? "false" : "true",
						"aria-label": `${options.collapsed ? "Expand" : "Collapse"} ${diff.path}`,
						title,
					})
					.on("click", options.onToggle)
					.children(
						h.svg
							.attrs({
								viewBox: "0 0 16 16",
								width: "14",
								height: "14",
								"aria-hidden": "true",
							})
							.children(
								h.path.attrs({
									d: "M6 3.5 10.5 8 6 12.5",
									stroke: "currentColor",
									"stroke-width": "1.6",
									fill: "none",
								}),
							),
						renderFileStatusBadge(h, diff.status),
						h.span
							.class("diff-viewer-path")
							.attrs({ title })
							.children(...renderSplitFilePath(h, diff.path, diff.oldPath)),
					),
				showModes
					? h.span
							.class("diff-mode-badge")
							.children(`${diff.oldMode} \u2192 ${diff.newMode}`)
					: View.text(""),
				diff.isBinary
					? h.span.class("diff-binary-chip").children("BIN")
					: h.span
							.class("diff-stats")
							.children(
								...renderDiffStatCounts(h, diff.additions, diff.deletions),
							),
				options.headerActions ?? View.text(""),
			),
			options.collapsed
				? View.text("")
				: h.div.class("diff-file-body").children(
						options.noticeBanner ?? View.text(""),
						diff.isTruncated
							? h.div
									.class("diff-truncated-notice")
									.attrs({ role: "status" })
									.children(
										"Large diff truncated to keep the interface responsive.",
									)
							: View.text(""),
						diff.isBinary
							? h.div
									.class("diff-empty-notice")
									.attrs({ role: "status" })
									.children(
										options.emptyNoticeOverride ??
											"Binary file \u2014 diff not shown.",
									)
							: rows.length === 0
								? h.div
										.class("diff-empty-notice")
										.attrs({ role: "status" })
										.children(
											options.emptyNoticeOverride ??
												formatEmptyTextNotice(diff),
										)
								: h.div
										.class("diff-horizontal")
										.attr("tabindex", "0")
										.children(
											h.div
												.class("diff-canvas")
												.style({ height: `${range.totalHeight}px` })
												.children(
													scrollTop === undefined
														? []
														: rows
																.slice(range.startIndex, range.endIndex)
																.map((row, index) =>
																	renderDiffRow(
																		h,
																		row,
																		range.startIndex + index,
																		options.gutterWidth,
																		options.selection,
																	),
																),
												),
										),
					),
		);
}
