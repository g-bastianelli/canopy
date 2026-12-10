import { type Mount, View } from "effect/ui";
import { Html, HtmlKeyboard } from "effect/ui/html";
import {
	CreateBranchDialog,
	DeleteBranchDialog,
	renderBranchContextMenu,
} from "../branches";
import { CommitDetailPanel } from "../commit-detail";
import {
	type OperationStateValue,
	readOperationGate,
	renderCommandErrorNotice,
	renderLoadingSkeleton,
} from "../components";
import type { HeadState } from "../ipc/bindings";
import { BranchDialogState } from "./graph-branch-state";
import { renderGraphRow } from "./graph-row-view";
import { resolveSelectedCommitHash } from "./graph-selection";
import { computeGraphColumnWidth, GRAPH_ROW_HEIGHT } from "./graph-svg";
import { GraphViewMessage, type GraphViewModel } from "./graph-view-model";
import { computeVisibleRange } from "./graph-viewport";

const graphViewportRef = Html.ref("GraphViewport", "div");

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

function renderEmptyRepository(
	h: Html.H<GraphViewMessage>,
	repositoryName: string,
	head: HeadState,
	isLoading: boolean,
): View.Content<GraphViewMessage> {
	const branchHint =
		head.kind === "unborn"
			? `Branch ${head.name} has no commits yet. Create an initial commit in your terminal, then refresh.`
			: "This repository does not have any commits yet.";
	return h.div
		.class("graph-empty-state")
		.attrs({ role: "region", "aria-label": `${repositoryName} graph` })
		.children(
			h.h2.class("graph-empty-title").children("No commits yet"),
			h.p.class("graph-empty-copy").children(branchHint),
			h.button
				.attr("type", "button")
				.class("shell-button", "shell-button-secondary")
				.disabled(isLoading)
				.attrs(isLoading ? { "aria-busy": "true" } : {})
				.on("click", GraphViewMessage.RequestedReload())
				.children(isLoading ? "Refreshing\u2026" : "Refresh"),
		);
}

function renderBranchDialog(
	h: Html.H<GraphViewMessage>,
	repositoryId: string,
	branchDialog: BranchDialogState | null,
	revision: number,
) {
	if (branchDialog === null) {
		return View.text("");
	}
	const key = `branch-dialog-${revision}`;
	return BranchDialogState.match(branchDialog, {
		CreateBranch: ({ commitHash, commitSubject, initialName, initialError }) =>
			CreateBranchDialog(h, {
				key,
				props: {
					repositoryId,
					commitHash,
					commitSubject,
					initialName,
					initialError,
				},
				onEmit: {
					Confirmed: ({ branchName, commitHash: targetHash }) =>
						GraphViewMessage.ConfirmedCreateBranch({
							branchName,
							commitHash: targetHash,
						}),
					Closed: () => GraphViewMessage.ClosedBranchDialog(),
				},
			}),
		DeleteBranch: ({ branchName, initialPlan, confirmationChanged }) =>
			DeleteBranchDialog(h, {
				key,
				props: {
					repositoryId,
					branchName,
					initialPlan,
					confirmationChanged,
				},
				onEmit: {
					Confirmed: ({
						branchName: targetBranch,
						expectedTipHash,
						expectedUnreachableCommitCount,
					}) =>
						GraphViewMessage.ConfirmedDeleteBranch({
							branchName: targetBranch,
							expectedTipHash,
							expectedUnreachableCommitCount,
						}),
					RequestedOpenWorktree: ({ worktree }) =>
						GraphViewMessage.RequestedOpenWorktreeFromDialog({ worktree }),
					Closed: () => GraphViewMessage.ClosedBranchDialog(),
				},
			}),
	});
}

export function renderGraphView(
	h: Html.H<GraphViewMessage>,
	repositoryName: string,
	repositoryId: string,
	model: GraphViewModel,
	operations: OperationStateValue,
	viewportMount: Mount.Issued<GraphViewMessage, never, HTMLElement, number>,
) {
	if (model.phase === "loading" && model.data === null) {
		return renderLoadingSkeleton(h, {
			className: "graph-loading",
			labelClassName: "graph-loading-label",
			statusText: `Loading graph for ${repositoryName}\u2026`,
			barWidths: [64, 52, 74, 48, 68, 58],
		});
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

	const reloadErrorBanner =
		model.reloadError !== null
			? renderCommandErrorNotice(h, {
					action: "Refresh graph",
					error: model.reloadError,
					onDismiss: GraphViewMessage.DismissedReloadError(),
					retry: {
						label: "Retry",
						onRetry: GraphViewMessage.RequestedReload(),
					},
				})
			: View.text("");

	if (data.rows.length === 0) {
		const emptyState = renderEmptyRepository(
			h,
			repositoryName,
			data.head,
			model.phase === "loading" || model.reloading,
		);
		return model.reloadError !== null
			? h.div
					.class("graph-surface")
					.attrs({ "data-repository-id": repositoryId })
					.children(reloadErrorBanner, emptyState)
			: emptyState;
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
	const gate = readOperationGate(operations, repositoryId);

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
				reloadErrorBanner,
				model.branchError !== null
					? renderCommandErrorNotice(h, {
							action: model.branchError.action,
							error: model.branchError.error,
							onDismiss: GraphViewMessage.DismissedBranchError(),
						})
					: View.text(""),
				h.div
					.ref(graphViewportRef)
					.class("graph-scroll")
					.attrs({
						role: "presentation",
						tabindex: renderedHasTabStop ? undefined : "0",
					})
					.on("click", GraphViewMessage.ClosedOverflow())
					.on("scroll", ({ top }) => GraphViewMessage.Scrolled({ top }))
					.on("keydown", rowNavShortcuts, { preventDefault: true })
					.onMount(viewportMount)
					.children(
						h.div
							.class("graph-header")
							.attrs({ role: "row", "aria-rowindex": "1" })
							.children(
								[
									["graph-refs-cell", "Branch / Tag"],
									["graph-lanes-cell", "Graph"],
									["graph-message-cell", "Message"],
									["graph-author-cell", "Author"],
									["graph-date-cell", "Date"],
								].map(([cellClass, label]) => {
									const cell = h.div.class("graph-header-cell", cellClass);
									const sized =
										cellClass === "graph-lanes-cell"
											? cell.style({ width: `${graphColumnWidth}px` })
											: cell;
									return sized.attrs({ role: "columnheader" }).children(label);
								}),
							),
						h.div
							.class("graph-canvas")
							.attrs({ role: "rowgroup" })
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
										model.hoverOverflowRowId ?? model.openOverflowRowId,
										hasAnySelection,
										openUpward,
										model.lastContextMenuOpener,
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
		model.contextMenu !== null
			? renderBranchContextMenu(h, model.contextMenu, gate, {
					onClose: GraphViewMessage.ClosedContextMenu(),
					onNavigate: (target) =>
						GraphViewMessage.NavigatedContextMenu({ target }),
					onCreateBranch: (commitHash, commitSubject) =>
						GraphViewMessage.RequestedCreateBranch({
							commitHash,
							commitSubject,
						}),
					onDeleteLocalBranch: (branchName, isLossyName) =>
						GraphViewMessage.RequestedDeleteBranch({ branchName, isLossyName }),
				})
			: View.text(""),
		renderBranchDialog(
			h,
			repositoryId,
			model.branchDialog,
			model.branchDialogRevision,
		),
	);
}
