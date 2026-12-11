import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { DiffLine, DiffLineKind } from "../ipc/bindings";

export const DIFF_ROW_HEIGHT = 20;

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

export interface DiffLineSelectionConfig<Msg> {
	readonly enabled: boolean;
	readonly selectedKeys: ReadonlySet<string>;
	readonly disabled: boolean;
	readonly onToggleLine: (
		hunkIndex: number,
		lineIndex: number,
		shiftKey: boolean,
	) => Msg;
}

export function diffLineKey(hunkIndex: number, lineIndex: number): string {
	return `${hunkIndex}:${lineIndex}`;
}

function assertNeverLineKind(value: never): never {
	throw new Error(`Unexpected diff line kind: ${JSON.stringify(value)}`);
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

function isSelectableKind(kind: DiffLineKind): boolean {
	return kind === "addition" || kind === "deletion";
}

type SelectionIndicator = "none" | "unselectable" | "unselected" | "selected";

function assertNeverIndicator(value: never): never {
	throw new Error(`Unexpected selection indicator: ${JSON.stringify(value)}`);
}

function renderSelectionMarker<Msg>(
	h: Html.H<Msg>,
	indicator: SelectionIndicator,
) {
	switch (indicator) {
		case "none": {
			return [];
		}
		case "unselectable": {
			return [
				h.span.class("diff-line-check-spacer").attrs({ "aria-hidden": "true" }),
			];
		}
		case "unselected": {
			return [h.span.class("diff-line-check").attrs({ "aria-hidden": "true" })];
		}
		case "selected": {
			return [
				h.span
					.class("diff-line-check", "diff-line-check-active")
					.attrs({ "aria-hidden": "true" })
					.children("\u2713"),
			];
		}
		default: {
			return assertNeverIndicator(indicator);
		}
	}
}

function renderLineCells<Msg>(
	h: Html.H<Msg>,
	line: DiffLine,
	gutterWidth: string,
	indicator: SelectionIndicator,
) {
	const oldNumber = line.oldLine === null ? "" : String(line.oldLine);
	const newNumber = line.newLine === null ? "" : String(line.newLine);
	return [
		...renderSelectionMarker(h, indicator),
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
	];
}

export function renderDiffRow<Msg>(
	h: Html.H<Msg>,
	row: DiffRow,
	rowIndex: number,
	gutterWidth: string,
	selection?: DiffLineSelectionConfig<Msg>,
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
	const selectable = selection?.enabled === true && isSelectableKind(line.kind);
	if (selectable) {
		const lineKey = diffLineKey(row.hunkIndex, row.lineIndex);
		const isSelected = selection.selectedKeys.has(lineKey);
		const lineKindLabel = line.kind === "addition" ? "added" : "removed";
		const lineNoLabel =
			line.kind === "addition" ? (line.newLine ?? "") : (line.oldLine ?? "");
		const contentSummary = line.text.trim();
		const lineLabel = `${isSelected ? "Deselect" : "Select"} ${lineKindLabel} line ${lineNoLabel}`;
		const ariaLabel =
			contentSummary.length > 0 ? `${lineLabel}: ${contentSummary}` : lineLabel;
		return h.button
			.key(row.key)
			.attr("type", "button")
			.class(
				"diff-row",
				lineRowClass(line.kind),
				"diff-line-selectable",
				...(isSelected ? ["diff-line-selected"] : []),
			)
			.style({ top: topStyle })
			.disabled(selection.disabled)
			.attrs({
				"aria-pressed": `${isSelected}`,
				"aria-label": ariaLabel,
				"data-selected": `${isSelected}`,
				"data-diff-line-kind": line.kind,
				"data-hunk-index": String(row.hunkIndex),
				"data-line-index": String(row.lineIndex),
			})
			.on("click", ({ shift }) =>
				selection.onToggleLine(row.hunkIndex, row.lineIndex, shift),
			)
			.children(
				...renderLineCells(
					h,
					line,
					gutterWidth,
					isSelected ? "selected" : "unselected",
				),
			);
	}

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
			...renderLineCells(
				h,
				line,
				gutterWidth,
				selection?.enabled === true ? "unselectable" : "none",
			),
		);
}
