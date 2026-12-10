import { type Mount, View } from "effect/ui";
import { Html, HtmlKeyboard } from "effect/ui/html";
import { CommitDetailPanel } from "../commit-detail";
import { renderCommandErrorNotice } from "../components";
import type { GraphCommit, HeadState } from "../ipc/bindings";
import type { WorktreeLabel } from "../worktrees";
import { renderRefsCell } from "./graph-ref-pills";
import { renderRowSvg } from "./graph-row-svg";
import {
	computeGraphColumnWidth,
	GRAPH_ROW_HEIGHT,
	laneColorVar,
	laneInkVar,
} from "./graph-svg";
import { resolveSelectedCommitHash } from "./graph-selection";
import { GraphViewMessage, type GraphViewModel } from "./graph-view-model";
import { computeVisibleRange } from "./graph-viewport";
import type { GraphLayoutRow } from "./lane-layout";
import { formatCommitTimestamp, type GraphRefLabel } from "./ref-labels";

const graphViewportRef = Html.ref("GraphViewport", "div");
export const selectedRowRef = Html.ref("SelectedGraphRow", "div");

const rowNavShortcuts = HtmlKeyboard.shortcuts([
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
]);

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
				commitHash: row.node.commit.hash,
			};
		}
		case "stash": {
			return {
				subject: row.node.stash.message,
				author: "",
				timestamp: formatCommitTimestamp(row.node.stash.timestamp),
				commitHash: undefined,
			};
		}
		case "workingCopy": {
			return {
				subject: `${row.node.changedFileCount} changed files`,
				author: "",
				timestamp: "",
				commitHash: undefined,
			};
		}
		default: {
			return assertNeverRowNode(row.node);
		}
	}
}

function renderGraphRow(
	h: Html.H<GraphViewMessage>,
	row: GraphLayoutRow<GraphCommit>,
	labels: ReadonlyArray<GraphRefLabel>,
	worktrees: ReadonlyArray<WorktreeLabel>,
	graphColumnWidth: number,
	selectedRowId: string | null,
	openOverflowRowId: string | null,
	hasAnySelection: boolean,
	openUpward: boolean,
): View.Content<GraphViewMessage> {
	const isSelected = row.id === selectedRowId;
	const isOverflowOpen = row.id === openOverflowRowId;
	const isMerge = row.parents.length > 1;
	const isWorkingCopy = row.node.kind === "workingCopy";
	const { subject, author, timestamp, commitHash } = describeRowColumns(row);
	const focusable = isSelected || (!hasAnySelection && row.rowIndex === 0);

	const baseRow = h.div
		.key(row.id)
		.class(
			"graph-row",
			...(isSelected ? ["graph-row-selected"] : []),
			...(isMerge ? ["graph-row-merge"] : []),
			...(isWorkingCopy ? ["graph-row-working-copy"] : []),
		);
	const rowWithRef = isSelected ? baseRow.ref(selectedRowRef) : baseRow;

	return rowWithRef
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
		})
		.on("click", GraphViewMessage.ClickedRow({ rowId: row.id }))
		.on("keydown", rowNavShortcuts, { preventDefault: true })
		.children(
			renderRefsCell(h, labels, worktrees, {
				rowId: row.id,
				openUpward,
				isOverflowOpen,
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
				.attrs({ role: "gridcell" })
				.children(timestamp),
		);
}

function renderEmptyRepository(
	h: Html.H<GraphViewMessage>,
	repositoryName: string,
	head: HeadState,
): View.Content<GraphViewMessage> {
	const branchHint =
		head.kind === "unborn"
			? `Unborn branch ${head.name}. Create an initial commit to start the branch graph.`
			: "This repository does not have any commits yet.";
	return h.div
		.class("graph-empty-state")
		.attrs({ role: "region", "aria-label": `${repositoryName} graph` })
		.children(
			h.h2.class("graph-empty-title").children("No commits yet"),
			h.p.class("graph-empty-copy").children(branchHint),
		);
}

export function renderGraphView(
	h: Html.H<GraphViewMessage>,
	repositoryName: string,
	repositoryId: string,
	model: GraphViewModel,
	viewportMount: Mount.Issued<GraphViewMessage, never, HTMLElement, number>,
): View.Content<GraphViewMessage> {
	if (model.phase === "loading" && model.data === null) {
		return h.div
			.class("graph-loading")
			.attrs({ role: "status", "aria-live": "polite" })
			.children(`Loading graph for ${repositoryName}\u2026`);
	}

	if (model.phase === "error" && model.snapshotError !== null) {
		return h.div.class("graph-error-wrap").children(
			renderCommandErrorNotice(h, {
				action: "Load graph",
				error: model.snapshotError,
				retry: {
					label: "Retry",
					onRetry: GraphViewMessage.RequestedReload(),
				},
			}),
		);
	}

	const data = model.data;
	if (data === null) {
		return View.text("");
	}

	if (data.rows.length === 0) {
		return renderEmptyRepository(h, repositoryName, data.head);
	}

	const graphColumnWidth = computeGraphColumnWidth(data.maxLanes);
	const range = computeVisibleRange(
		data.rows.length,
		model.scrollTop,
		model.viewportHeight,
	);
	const visibleRows = data.rows.slice(range.startIndex, range.endIndex);
	const hasAnySelection =
		model.selectedRowId !== null &&
		data.rows.some((row) => row.id === model.selectedRowId);
	const renderedHasTabStop = visibleRows.some(
		(row) =>
			row.id === model.selectedRowId ||
			(!hasAnySelection && row.rowIndex === 0),
	);
	const selectedCommitHash = resolveSelectedCommitHash(model);

	return h.div.class("graph-workbench").children(
		h.div
			.class("graph-surface")
			.attrs({
				role: "grid",
				"aria-label": `${repositoryName} commit graph`,
				"aria-rowcount": String(data.rows.length + 1),
				"data-repository-id": repositoryId,
			})
			.children(
				h.div
					.ref(graphViewportRef)
					.class("graph-scroll")
					.attrs({
						tabindex: renderedHasTabStop ? undefined : "0",
					})
					.on("scroll", ({ top }) => GraphViewMessage.Scrolled({ top }))
					.on("keydown", rowNavShortcuts, { preventDefault: true })
					.onMount(viewportMount)
					.children(
						h.div
							.class("graph-header")
							.attrs({ role: "row", "aria-rowindex": "1" })
							.children(
								h.div
									.class("graph-header-cell", "graph-refs-cell")
									.attrs({ role: "columnheader" })
									.children("Branch / Tag"),
								h.div
									.class("graph-header-cell", "graph-lanes-cell")
									.style({ width: `${graphColumnWidth}px` })
									.attrs({ role: "columnheader" })
									.children("Graph"),
								h.div
									.class("graph-header-cell", "graph-message-cell")
									.attrs({ role: "columnheader" })
									.children("Message"),
								h.div
									.class("graph-header-cell", "graph-author-cell")
									.attrs({ role: "columnheader" })
									.children("Author"),
								h.div
									.class("graph-header-cell", "graph-date-cell")
									.attrs({ role: "columnheader" })
									.children("Date"),
							),
						h.div
							.class("graph-canvas")
							.style({ height: `${range.totalHeight}px` })
							.children(
								visibleRows.map((row) => {
									const labels =
										row.node.kind === "commit"
											? (data.refLabelsByCommit.get(row.node.commit.hash) ?? [])
											: [];
									const worktrees =
										row.node.kind === "commit"
											? (data.worktreeLabelsByCommit.get(
													row.node.commit.hash,
												) ?? [])
											: [];
									const offsetInViewport =
										row.rowIndex * GRAPH_ROW_HEIGHT - model.scrollTop;
									const openUpward =
										offsetInViewport > model.viewportHeight - 160 &&
										offsetInViewport > 120;
									return renderGraphRow(
										h,
										row,
										labels,
										worktrees,
										graphColumnWidth,
										model.selectedRowId,
										model.openOverflowRowId,
										hasAnySelection,
										openUpward,
									);
								}),
							),
						model.loadingNextPage
							? h.div
									.class("graph-page-status")
									.attrs({ role: "status", "aria-live": "polite" })
									.children("Loading older commits\u2026")
							: model.nextPageError !== null
								? renderCommandErrorNotice(h, {
										action: "Load older commits",
										error: model.nextPageError,
										onDismiss: GraphViewMessage.DismissedNextPageError(),
										retry: {
											label: "Retry",
											onRetry: GraphViewMessage.RetriedNextPage(),
										},
									})
								: model.blockedNextPageOffset !== null
									? h.div
											.class("graph-page-status")
											.children(
												h.span.children("Older history failed to load."),
												h.button
													.attr("type", "button")
													.class("shell-button", "shell-button-secondary")
													.on("click", GraphViewMessage.RetriedNextPage())
													.children("Retry loading older commits"),
											)
									: View.text(""),
					),
			),
		selectedCommitHash !== null
			? CommitDetailPanel(h, {
					key: `${repositoryId}:${selectedCommitHash}`,
					props: {
						repositoryId,
						commitHash: selectedCommitHash,
						loadedCommitHashes: data.commitHashes,
					},
					onEmit: {
						SelectedParent: ({ hash }) =>
							GraphViewMessage.SelectedParentCommit({ hash }),
						RequestedClose: () => GraphViewMessage.ClearedSelection(),
					},
				})
			: View.text(""),
	);
}
