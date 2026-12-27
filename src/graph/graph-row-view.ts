import type { View } from "effect/ui";
import { Html } from "effect/ui/html";
import type { OperationGate } from "../components";
import type {
	GraphCommit,
	PullRequestLookupResult,
	StashEntry,
} from "../ipc/bindings";
import { readAuthorAvatarUrl } from "../pull-requests";
import { formatWorkingCopyRowLabel } from "../working-copy";
import type { WorktreeLabel } from "../worktrees";
import type { BranchContextMenuOpener } from "./graph-branch-state";
import { renderRefsCell } from "./graph-ref-pills";
import {
	branchContextMenuRowOpenerRef,
	buildRowContextMenuMessage,
	makeRowShortcuts,
	matchesCommitOpener,
	matchesStashOpener,
	renderStashRefsCell,
	resolveRowContextMenuTarget,
	stashContextMenuRowOpenerRef,
} from "./graph-row-interactions";
import { renderRowSvg } from "./graph-row-svg";
import type { StashContextMenuOpener } from "./graph-stash-state";
import { GRAPH_ROW_HEIGHT, laneColorVar, laneInkVar } from "./graph-svg";
import { GraphViewMessage } from "./graph-view-model";
import type { GraphLayoutRow } from "./lane-layout";
import {
	formatCommitTimestamp,
	formatCommitTimestampFull,
	type GraphRefLabel,
} from "./ref-labels";

export const selectedRowRef = Html.ref("SelectedGraphRow", "div");

function assertNeverRowNode(value: never): never {
	throw new Error(`Unexpected graph row node: ${JSON.stringify(value)}`);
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

function buildRowAttrs(
	row: GraphLayoutRow<GraphCommit>,
	isSelected: boolean,
	focusable: boolean,
	stashEntry?: StashEntry,
) {
	const ariaSelected: "true" | "false" = isSelected ? "true" : "false";
	const base = {
		role: "row" as const,
		"aria-rowindex": String(row.rowIndex + 2),
		"aria-selected": ariaSelected,
		tabindex: focusable ? "0" : "-1",
	};
	switch (row.node.kind) {
		case "commit": {
			return { ...base, "data-commit-hash": row.node.commit.hash };
		}
		case "workingCopy": {
			return {
				...base,
				"data-row-kind": "working-copy",
				"data-changed-file-count": String(row.node.changedFileCount),
			};
		}
		case "stash": {
			return {
				...base,
				"data-row-kind": "stash",
				"data-stash-hash": stashEntry?.hash ?? row.node.stash.id,
				...(stashEntry?.selector !== null && stashEntry?.selector !== undefined
					? { "data-stash-selector": stashEntry.selector }
					: {}),
			};
		}
		default: {
			return assertNeverRowNode(row.node);
		}
	}
}

function resolveRowFocusRef(
	row: GraphLayoutRow<GraphCommit>,
	isSelected: boolean,
	contextMenuOpener: BranchContextMenuOpener | null,
	stashContextMenuOpener: StashContextMenuOpener | null,
) {
	if (isSelected) {
		return selectedRowRef;
	}
	if (
		row.node.kind === "commit" &&
		matchesCommitOpener(contextMenuOpener, row.node.commit.hash)
	) {
		return branchContextMenuRowOpenerRef;
	}
	if (matchesStashOpener(stashContextMenuOpener, row.id)) {
		return stashContextMenuRowOpenerRef;
	}
	return null;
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
	stashContextMenuOpener: StashContextMenuOpener | null = null,
	stashEntry?: StashEntry,
	pullRequestResult: PullRequestLookupResult | null = null,
	operationGate: OperationGate = { busy: false, operation: null },
	paradevAvailable = false,
): View.Content<GraphViewMessage> {
	const isSelected = row.id === selectedRowId;
	const isMerge = row.parents.length > 1;
	const isWorkingCopy = row.node.kind === "workingCopy";
	const isStash = row.node.kind === "stash";
	const { subject, author, timestamp, timestampTitle, commitHash } =
		describeRowColumns(row);
	const focusable = isSelected || (!hasAnySelection && row.rowIndex === 0);
	const commitContext =
		commitHash !== undefined ? { commitHash, commitSubject: subject } : null;
	const menuTarget = resolveRowContextMenuTarget(row, stashEntry);
	const focusRef = resolveRowFocusRef(
		row,
		isSelected,
		contextMenuOpener,
		stashContextMenuOpener,
	);

	const baseRow = h.div
		.key(row.id)
		.class(
			"graph-row",
			...(isSelected ? ["graph-row-selected"] : []),
			...(isMerge ? ["graph-row-merge"] : []),
			...(isWorkingCopy ? ["graph-row-working-copy"] : []),
			...(isStash ? ["graph-row-stash"] : []),
		);
	const rowWithRef = focusRef !== null ? baseRow.ref(focusRef) : baseRow;

	return rowWithRef
		.style({
			top: `${row.rowIndex * GRAPH_ROW_HEIGHT}px`,
			"--lane-color": laneColorVar(row.col),
			"--lane-ink": laneInkVar(row.col),
		})
		.attrs(buildRowAttrs(row, isSelected, focusable, stashEntry))
		.on("click", GraphViewMessage.ClickedRow({ rowId: row.id }))
		.on("keydown", makeRowShortcuts(row.id, menuTarget), {
			preventDefault: true,
		})
		.on(
			"contextmenu",
			({ x, y }) => buildRowContextMenuMessage(menuTarget, x, y),
			{ preventDefault: true },
		)
		.children(
			row.node.kind === "stash"
				? renderStashRefsCell(h, row.node.stash.message)
				: renderRefsCell(h, labels, worktrees, {
						rowId: row.id,
						paradevAvailable,
						openUpward,
						isOverflowOpen: row.id === openOverflowRowId,
						commitContext,
						contextMenuOpener,
						pullRequestResult,
						operationGate,
					}),
			h.div
				.class("graph-lanes-cell")
				.style({ width: `${graphColumnWidth}px` })
				.attrs({ role: "gridcell" })
				.children(
					renderRowSvg(
						h,
						row,
						labels.length > 0 || worktrees.length > 0 || isStash,
						graphColumnWidth,
						row.node.kind === "commit"
							? readAuthorAvatarUrl(
									pullRequestResult,
									row.node.commit.authorEmail,
								)
							: null,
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

export const CLEAR_OVERFLOW_PATCH = {
	openOverflowRowId: null,
	hoverOverflowRowId: null,
	suppressedHoverOverflowRowId: null,
} as const;

export function closeOverflowPatch(hoverOverflowRowId: string | null) {
	return {
		openOverflowRowId: null,
		hoverOverflowRowId: null,
		suppressedHoverOverflowRowId: hoverOverflowRowId,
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
