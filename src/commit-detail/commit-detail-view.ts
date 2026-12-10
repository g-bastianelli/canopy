import { type Mount, View } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
	renderCloseIcon,
	renderCommandErrorNotice,
	renderLoadingSkeleton,
} from "../components";
import type { ChangedFile, CommitDetail } from "../ipc/bindings";
import {
	changedFileKey,
	CommitDetailMessage,
	type CommitDetailModel,
} from "./commit-detail-model";
import { renderCommitMetadataSection } from "./commit-metadata-view";
import {
	formatDiffTitle,
	renderDiffView,
	renderFileStatusBadge,
} from "./diff-view";
import { renderDiffStatCounts, renderSplitFilePath } from "./file-path-label";

function renderPanelHeader(h: Html.H<CommitDetailMessage>, commitHash: string) {
	return h.div
		.class("commit-detail-header")
		.children(
			h.div
				.class("commit-detail-header-title")
				.children(
					h.span.class("commit-detail-kicker").children("Commit"),
					h.code
						.class("commit-detail-short-sha")
						.attrs({ title: commitHash })
						.children(commitHash.slice(0, 7)),
				),
			h.button
				.attr("type", "button")
				.class("commit-detail-close")
				.attrs({ "aria-label": "Close commit detail", title: "Close detail" })
				.on("click", CommitDetailMessage.ClickedClose())
				.children(renderCloseIcon(h, 14)),
		);
}

function renderFileRow(
	h: Html.H<CommitDetailMessage>,
	file: ChangedFile,
	selectedKey: string | null,
) {
	const key = changedFileKey(file);
	const isSelected = key === selectedKey;
	const displayPath = formatDiffTitle(file.path, file.oldPath);

	return h.li
		.key(key)
		.class("commit-file-item")
		.children(
			h.button
				.attr("type", "button")
				.class(
					"commit-file-button",
					...(isSelected ? ["commit-file-button-selected"] : []),
				)
				.attrs({
					"aria-pressed": `${isSelected}`,
					"data-file-path": file.path,
					title: displayPath,
				})
				.on("click", CommitDetailMessage.ClickedFile({ file }))
				.children(
					renderFileStatusBadge(h, file.status),
					h.span
						.class("commit-file-path")
						.children(...renderSplitFilePath(h, file.path, file.oldPath)),
					file.isBinary
						? h.span.class("diff-binary-chip").children("BIN")
						: h.span
								.class("commit-file-stats")
								.children(
									...renderDiffStatCounts(h, file.additions, file.deletions),
								),
				),
		);
}

function renderChangedFilesSection(
	h: Html.H<CommitDetailMessage>,
	detail: CommitDetail,
	selectedFile: ChangedFile | null,
) {
	const selectedKey =
		selectedFile !== null ? changedFileKey(selectedFile) : null;
	const isMerge = detail.parents.length > 1;

	return h.section
		.class("commit-files-section")
		.attrs({ "aria-label": "Changed files" })
		.children(
			h.div
				.class("commit-section-header")
				.children(
					h.span
						.class("commit-section-title")
						.children(`Changed files (${detail.files.length})`),
					isMerge
						? h.span
								.class("commit-first-parent-badge")
								.children("vs. first parent")
						: View.text(""),
				),
			detail.files.length === 0
				? h.p
						.class("commit-files-empty")
						.children("No file changes in this commit.")
				: h.ul
						.class("commit-files-list")
						.children(
							detail.files.map((file) => renderFileRow(h, file, selectedKey)),
						),
		);
}

function assertNeverDiffPhase(value: never): never {
	throw new Error(`Unexpected diff phase: ${JSON.stringify(value)}`);
}

function renderDiffSection(
	h: Html.H<CommitDetailMessage>,
	model: CommitDetailModel,
	diffMount: Mount.Issued<CommitDetailMessage, never, HTMLElement, number>,
) {
	switch (model.diffPhase) {
		case "idle": {
			return h.div
				.class("commit-diff-placeholder")
				.children("Select a changed file to inspect its diff.");
		}
		case "loading": {
			const name = model.selectedFile?.path ?? "file";
			return renderLoadingSkeleton(h, {
				className: "commit-diff-loading",
				statusText: `Loading diff for ${name}\u2026`,
				barWidths: [78, 62, 84, 56],
			});
		}
		case "error": {
			if (model.diffError === null) {
				return View.text("");
			}
			return h.div.class("commit-diff-error").children(
				renderCommandErrorNotice(h, {
					action: "Load file diff",
					error: model.diffError,
					retry: {
						label: "Retry",
						onRetry: CommitDetailMessage.RequestedRetryFileDiff(),
					},
				}),
			);
		}
		case "ready": {
			if (model.diff === null) {
				return View.text("");
			}
			return renderDiffView(h, {
				diff: model.diff,
				rows: model.diffRows,
				scrollTop: model.diffScrollTop,
				viewportHeight: model.diffViewportHeight,
				onScroll: (top) => CommitDetailMessage.ScrolledDiff({ top }),
				viewportMount: diffMount,
			});
		}
		default: {
			return assertNeverDiffPhase(model.diffPhase);
		}
	}
}

export function renderCommitDetailPanel(
	h: Html.H<CommitDetailMessage>,
	commitHash: string,
	loadedCommitHashes: ReadonlySet<string>,
	model: CommitDetailModel,
	diffMount: Mount.Issued<CommitDetailMessage, never, HTMLElement, number>,
): View.Content<CommitDetailMessage> {
	const hasOpenDiff = model.selectedFile !== null;

	return h.aside
		.class(
			"commit-detail-panel",
			...(hasOpenDiff ? ["commit-detail-panel-with-diff"] : []),
		)
		.attrs({
			"aria-label": `Commit detail ${commitHash.slice(0, 7)}`,
			"data-commit-hash": commitHash,
		})
		.children(
			renderPanelHeader(h, commitHash),
			model.phase === "loading"
				? renderLoadingSkeleton(h, {
						className: "commit-detail-loading",
						statusText: `Loading commit ${commitHash.slice(0, 7)}\u2026`,
						barWidths: [82, 65, 90, 54],
					})
				: model.phase === "error" && model.detailError !== null
					? h.div.class("commit-detail-error").children(
							renderCommandErrorNotice(h, {
								action: "Load commit detail",
								error: model.detailError,
								retry: {
									label: "Retry",
									onRetry: CommitDetailMessage.RequestedRetryDetail(),
								},
							}),
						)
					: model.detail !== null
						? h.div
								.class("commit-detail-body-scroll")
								.children(
									h.div
										.class("commit-detail-summary-pane")
										.children(
											renderCommitMetadataSection(
												h,
												model.detail,
												model,
												loadedCommitHashes,
											),
											renderChangedFilesSection(
												h,
												model.detail,
												model.selectedFile,
											),
										),
									renderDiffSection(h, model, diffMount),
								)
						: View.text(""),
		);
}
