import type { View } from "effect/ui";
import { Html, HtmlKeyboard } from "effect/ui/html";
import type { GraphCommit } from "../ipc/bindings";
import { formatWorkingCopyRowLabel } from "../working-copy";
import type { WorktreeLabel } from "../worktrees";
import { BranchContextMenuOpener } from "./graph-branch-state";
import { renderRefsCell } from "./graph-ref-pills";
import { renderRowSvg } from "./graph-row-svg";
import { GRAPH_ROW_HEIGHT, laneColorVar, laneInkVar } from "./graph-svg";
import { GraphViewMessage } from "./graph-view-model";
import type { GraphLayoutRow } from "./lane-layout";
import {
	formatCommitTimestamp,
	formatCommitTimestampFull,
	type GraphRefLabel,
} from "./ref-labels";

export const selectedRowRef = Html.ref("SelectedGraphRow", "div");
export const branchContextMenuRowOpenerRef = Html.ref(
	"BranchContextMenuRowOpener",
	"div",
);

function matchesCommitOpener(
	opener: BranchContextMenuOpener | null,
	commitHash: string | undefined,
): boolean {
	if (opener === null || commitHash === undefined) {
		return false;
	}
	return BranchContextMenuOpener.match(opener, {
		Commit: (target) => target.commitHash === commitHash,
		LocalBranch: () => false,
	});
}

function assertNeverRowNode(value: never): never {
	throw new Error(`Unexpected graph row node: ${JSON.stringify(value)}`);
}

function makeRowShortcuts(
	rowId: string,
	commitContext: {
		readonly commitHash: string;
		readonly commitSubject: string;
	} | null,
) {
	return HtmlKeyboard.shortcuts([
		{
			key: "ArrowUp",
			message: GraphViewMessage.PressedRowNav({ direction: "prev" }),
		},
		{
			key: "ArrowDown",
			message: GraphViewMessage.PressedRowNav({ direction: "next" }),
		},
		{
			key: "Home",
			message: GraphViewMessage.PressedRowNav({ direction: "first" }),
		},
		{
			key: "End",
			message: GraphViewMessage.PressedRowNav({ direction: "last" }),
		},
		{
			key: "Enter",
			message: GraphViewMessage.ClickedRow({ rowId }),
		},
		{
			key: " ",
			message: GraphViewMessage.ClickedRow({ rowId }),
		},
		...(commitContext !== null
			? [
					{
						key: "ContextMenu",
						message: GraphViewMessage.OpenedCommitMenu({
							commitHash: commitContext.commitHash,
							commitSubject: commitContext.commitSubject,
							x: 24,
							y: 24,
						}),
					},
					{
						key: "F10",
						shift: true,
						message: GraphViewMessage.OpenedCommitMenu({
							commitHash: commitContext.commitHash,
							commitSubject: commitContext.commitSubject,
							x: 24,
							y: 24,
						}),
					},
				]
			: []),
	]);
}

function describeRowColumns(row: GraphLayoutRow<GraphCommit>) {
	switch (row.node.kind) {
		case "commit": {
			return {
				subject: row.node.commit.subject,
				author: row.node.commit.authorName,
				timestamp: formatCommitTimestamp(row.node.commit.authorTimestamp),
				timestampTitle: formatCommitTimestampFull(
					row.node.commit.authorTimestamp,
				),
				commitHash: row.node.commit.hash,
			};
		}
		case "stash": {
			return {
				subject: row.node.stash.message,
				author: "",
				timestamp: formatCommitTimestamp(row.node.stash.timestamp),
				timestampTitle: formatCommitTimestampFull(row.node.stash.timestamp),
				commitHash: undefined,
			};
		}
		case "workingCopy": {
			return {
				subject: formatWorkingCopyRowLabel(row.node.changedFileCount),
				author: "",
				timestamp: "",
				timestampTitle: "",
				commitHash: undefined,
			};
		}
		default: {
			return assertNeverRowNode(row.node);
		}
	}
}

export function renderGraphRow(
	h: Html.H<GraphViewMessage>,
	row: GraphLayoutRow<GraphCommit>,
	labels: ReadonlyArray<GraphRefLabel>,
	worktrees: ReadonlyArray<WorktreeLabel>,
	graphColumnWidth: number,
	selectedRowId: string | null,
	openOverflowRowId: string | null,
	hasAnySelection: boolean,
	openUpward: boolean,
	contextMenuOpener: BranchContextMenuOpener | null = null,
): View.Content<GraphViewMessage> {
	const isSelected = row.id === selectedRowId;
	const isCommitOpener =
		!isSelected &&
		matchesCommitOpener(
			contextMenuOpener,
			row.node.kind === "commit" ? row.node.commit.hash : undefined,
		);
	const isOverflowOpen = row.id === openOverflowRowId;
	const isMerge = row.parents.length > 1;
	const isWorkingCopy = row.node.kind === "workingCopy";
	const { subject, author, timestamp, timestampTitle, commitHash } =
		describeRowColumns(row);
	const focusable = isSelected || (!hasAnySelection && row.rowIndex === 0);

	const commitContext =
		commitHash !== undefined ? { commitHash, commitSubject: subject } : null;

	const baseRow = h.div
		.key(row.id)
		.class(
			"graph-row",
			...(isSelected ? ["graph-row-selected"] : []),
			...(isMerge ? ["graph-row-merge"] : []),
			...(isWorkingCopy ? ["graph-row-working-copy"] : []),
		);
	const rowWithRef = isSelected
		? baseRow.ref(selectedRowRef)
		: isCommitOpener
			? baseRow.ref(branchContextMenuRowOpenerRef)
			: baseRow;
	const rowWithAttrs = rowWithRef
		.style({
			top: `${row.rowIndex * GRAPH_ROW_HEIGHT}px`,
			"--lane-color": laneColorVar(row.col),
			"--lane-ink": laneInkVar(row.col),
		})
		.attrs({
			role: "row",
			"aria-rowindex": String(row.rowIndex + 2),
			"aria-selected": `${isSelected}`,
			tabindex: focusable ? "0" : "-1",
			...(commitHash !== undefined ? { "data-commit-hash": commitHash } : {}),
			...(row.node.kind === "workingCopy"
				? {
						"data-row-kind": "working-copy",
						"data-changed-file-count": String(row.node.changedFileCount),
					}
				: {}),
		})
		.on("click", GraphViewMessage.ClickedRow({ rowId: row.id }))
		.on("keydown", makeRowShortcuts(row.id, commitContext), {
			preventDefault: true,
		});

	const interactiveRow =
		commitContext !== null
			? rowWithAttrs.on(
					"contextmenu",
					({ x, y }) =>
						GraphViewMessage.OpenedCommitMenu({
							commitHash: commitContext.commitHash,
							commitSubject: commitContext.commitSubject,
							x,
							y,
						}),
					{ preventDefault: true },
				)
			: rowWithAttrs;

	return interactiveRow.children(
		renderRefsCell(h, labels, worktrees, {
			rowId: row.id,
			openUpward,
			isOverflowOpen,
			commitContext,
			contextMenuOpener,
		}),
		h.div
			.class("graph-lanes-cell")
			.style({ width: `${graphColumnWidth}px` })
			.attrs({ role: "gridcell" })
			.children(
				renderRowSvg(
					h,
					row,
					labels.length > 0 || worktrees.length > 0,
					graphColumnWidth,
				),
			),
		h.div
			.class("graph-message-cell")
			.attrs({ role: "gridcell", title: subject })
			.children(subject),
		h.div
			.class("graph-author-cell")
			.attrs({ role: "gridcell", title: author })
			.children(author),
		h.div
			.class("graph-date-cell")
			.attrs({
				role: "gridcell",
				...(timestampTitle.length > 0 ? { title: timestampTitle } : {}),
			})
			.children(timestamp),
	);
}

export function toggleOverflowPatch(
	model: {
		readonly openOverflowRowId: string | null;
		readonly hoverOverflowRowId: string | null;
	},
	rowId: string,
) {
	if (model.openOverflowRowId === rowId) {
		return {
			openOverflowRowId: null,
			hoverOverflowRowId: null,
			suppressedHoverOverflowRowId:
				model.hoverOverflowRowId === rowId ? rowId : null,
		};
	}
	return {
		openOverflowRowId: rowId,
		hoverOverflowRowId: model.hoverOverflowRowId === rowId ? rowId : null,
		suppressedHoverOverflowRowId: null,
	};
}

export function enterOverflowPatch(
	model: { readonly openOverflowRowId: string | null },
	rowId: string,
) {
	return {
		hoverOverflowRowId: rowId,
		...(model.openOverflowRowId !== null && model.openOverflowRowId !== rowId
			? { openOverflowRowId: null }
			: {}),
	};
}

export function leaveOverflowPatch(
	model: {
		readonly hoverOverflowRowId: string | null;
		readonly suppressedHoverOverflowRowId: string | null;
	},
	rowId: string,
) {
	return {
		hoverOverflowRowId:
			model.hoverOverflowRowId === rowId ? null : model.hoverOverflowRowId,
		suppressedHoverOverflowRowId:
			model.suppressedHoverOverflowRowId === rowId
				? null
				: model.suppressedHoverOverflowRowId,
	};
}
