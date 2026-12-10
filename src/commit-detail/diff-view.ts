import { Schema } from "effect";
import { type Mount, View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type {
	DiffLine,
	DiffLineKind,
	FileChangeStatus,
	FileDiff,
} from "../ipc/bindings";
import { renderDiffStatCounts, renderSplitFilePath } from "./file-path-label";

export const DIFF_ROW_HEIGHT = 20;
export const DEFAULT_DIFF_VIEWPORT_HEIGHT = 360;
const DIFF_OVERSCAN_ROWS = 12;

export type DiffRow =
	| {
			readonly kind: "hunkHeader";
			readonly key: string;
			readonly hunkIndex: number;
			readonly header: string;
	  }
	| {
			readonly kind: "line";
			readonly key: string;
			readonly hunkIndex: number;
			readonly lineIndex: number;
			readonly line: DiffLine;
	  };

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

function assertNeverLineKind(value: never): never {
	throw new Error(`Unexpected diff line kind: ${JSON.stringify(value)}`);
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

function lineSign(kind: DiffLineKind): string {
	switch (kind) {
		case "context": {
			return " ";
		}
		case "addition": {
			return "+";
		}
		case "deletion": {
			return "-";
		}
		case "noNewline": {
			return "\\";
		}
		default: {
			return assertNeverLineKind(kind);
		}
	}
}

function lineRowClass(kind: DiffLineKind): string {
	switch (kind) {
		case "context": {
			return "diff-line-context";
		}
		case "addition": {
			return "diff-line-addition";
		}
		case "deletion": {
			return "diff-line-deletion";
		}
		case "noNewline": {
			return "diff-line-nonewline";
		}
		default: {
			return assertNeverLineKind(kind);
		}
	}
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

function renderDiffRow<Msg>(
	h: Html.H<Msg>,
	row: DiffRow,
	rowIndex: number,
	gutterWidth: string,
): View.Content<Msg> {
	const topStyle = `${rowIndex * DIFF_ROW_HEIGHT}px`;
	if (row.kind === "hunkHeader") {
		return h.div
			.key(row.key)
			.class("diff-row", "diff-hunk-header")
			.style({ top: topStyle })
			.attrs({ "data-hunk-index": String(row.hunkIndex) })
			.children(row.header);
	}

	const { line } = row;
	const oldNumber = line.oldLine === null ? "" : String(line.oldLine);
	const newNumber = line.newLine === null ? "" : String(line.newLine);
	return h.div
		.key(row.key)
		.class("diff-row", lineRowClass(line.kind))
		.style({ top: topStyle })
		.attrs({
			"data-diff-line-kind": line.kind,
			"data-hunk-index": String(row.hunkIndex),
			"data-line-index": String(row.lineIndex),
		})
		.children(
			h.span
				.class("diff-gutter", "diff-gutter-old")
				.style({ width: gutterWidth })
				.attrs({ "aria-hidden": "true" })
				.children(oldNumber),
			h.span
				.class("diff-gutter", "diff-gutter-new")
				.style({ width: gutterWidth })
				.attrs({ "aria-hidden": "true" })
				.children(newNumber),
			h.span
				.class("diff-line-sign")
				.attrs({ "aria-hidden": "true" })
				.children(lineSign(line.kind)),
			h.span.class("diff-line-text").children(line.text),
		);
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
		readonly scrollTop: number;
		readonly viewportHeight: number;
		readonly onScroll: (top: number) => Msg;
		readonly viewportMount: Mount.Issued<Msg, never, HTMLElement, number>;
	},
): View.Content<Msg> {
	const { diff, rows, scrollTop, viewportHeight } = options;
	const title = formatDiffTitle(diff.path, diff.oldPath);
	const showModes =
		diff.oldMode !== null &&
		diff.newMode !== null &&
		diff.oldMode !== diff.newMode;
	const range = computeDiffVisibleRange(rows.length, scrollTop, viewportHeight);
	const gutterWidth = computeDiffGutterWidth(rows);

	return h.section
		.class("diff-viewer")
		.attrs({ "aria-label": `Diff for ${diff.path}` })
		.children(
			h.div.class("diff-viewer-header").children(
				renderFileStatusBadge(h, diff.status),
				h.span
					.class("diff-viewer-path")
					.attrs({ title })
					.children(...renderSplitFilePath(h, diff.path, diff.oldPath)),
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
			),
			diff.isTruncated
				? h.div
						.class("diff-truncated-notice")
						.attrs({ role: "status" })
						.children("Large diff truncated to keep the interface responsive.")
				: View.text(""),
			diff.isBinary
				? h.div
						.class("diff-empty-notice")
						.attrs({ role: "status" })
						.children("Binary file \u2014 diff not shown.")
				: rows.length === 0
					? h.div
							.class("diff-empty-notice")
							.attrs({ role: "status" })
							.children(formatEmptyTextNotice(diff))
					: h.div
							.class("diff-viewport")
							.attrs({
								tabindex: "0",
								role: "region",
								"aria-label": "Unified diff",
							})
							.on("scroll", ({ top }) => options.onScroll(top))
							.onMount(options.viewportMount)
							.children(
								h.div
									.class("diff-canvas")
									.style({ height: `${range.totalHeight}px` })
									.children(
										rows
											.slice(range.startIndex, range.endIndex)
											.map((row, index) =>
												renderDiffRow(
													h,
													row,
													range.startIndex + index,
													gutterWidth,
												),
											),
									),
							),
		);
}
