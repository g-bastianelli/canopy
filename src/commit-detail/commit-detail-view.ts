import { Schema, Stream } from "effect";
import { Mount, View } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
	renderCloseIcon,
	renderCommandErrorNotice,
	renderDiffStatCounts,
	renderLoadingSkeleton,
	renderSplitFilePath,
} from "../components";
import type { ChangedFile, CommitDetail } from "../ipc/bindings";
import {
	changedFileKey,
	CommitDetailMessage,
	type CommitDetailModel,
} from "./commit-detail-model";
import { renderDiffReview, renderReviewButton } from "./diff-review-view";
import { renderCommitMetadataSection } from "./commit-metadata-view";
import {
	formatDiffTitle,
	renderDiffView,
	renderFileStatusBadge,
} from "./diff-view";
import { RevealReviewFile } from "./review-viewport";

// Escape closes the review in the graph without clicking the panel button.
export const ObserveCommitReview = Mount.makeStream(
	"ObserveCommitReview",
	{ args: { open: Schema.Boolean } },
	(_node: HTMLElement, _initial, changes) =>
		changes.pipe(
			Stream.drop(1),
			Stream.filter(({ open }) => !open),
		),
);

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

	const button = h.button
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
		.on("click", CommitDetailMessage.ClickedFile({ file }));
	const row = isSelected ? button.onMount(RevealReviewFile()) : button;

	return h.li
		.key(key)
		.class("commit-file-item")
		.children(
			row.children(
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
	selectedKey: string | null,
	open: boolean,
) {
	const first = detail.files[0];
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
					first !== undefined && !open
						? renderReviewButton(
								h,
								CommitDetailMessage.ClickedFile({ file: first }),
							)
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

export function renderCommitDetailPanel(
	h: Html.H<CommitDetailMessage>,
	commitHash: string,
	loadedCommitHashes: ReadonlySet<string>,
	model: CommitDetailModel,
	open: boolean,
): View.Content<CommitDetailMessage> {
	const panel = h.aside
		.class("commit-detail-panel")
		.onMount(
			ObserveCommitReview({ open }).pipe(
				Mount.map(() => CommitDetailMessage.ReviewClosed()),
			),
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
												open ? model.review.window.activeKey : null,
												open,
											),
										),
								)
						: View.text(""),
		);

	const count = model.detail?.files.length ?? 0;
	const summary =
		model.phase === "loading"
			? "Loading…"
			: model.phase === "error"
				? "Unable to load commit"
				: count === 0
					? "No file changes"
					: count === 1
						? "1 file"
						: `${count} files`;
	return h.div.class("detail-workspace").children(
		panel,
		open
			? renderDiffReview(h, {
					review: model.review,
					title: `Commit ${commitHash.slice(0, 7)} · ${summary}`,
					files: model.detail?.files ?? [],
					keyOf: changedFileKey,
					results: model.files,
					onClose: CommitDetailMessage.ClickedCloseReview(),
					onRetry: (file) =>
						CommitDetailMessage.RequestedRetryFileDiff({ file }),
					onMeasure: (window) => CommitDetailMessage.MeasuredReview({ window }),
					render: (file, result, top, collapsed) =>
						renderDiffView(h, {
							diff: result.diff,
							rows: result.rows,
							gutterWidth: result.gutterWidth,
							scrollTop: top,
							viewportHeight: model.review.window.height,
							collapsed,
							onToggle: CommitDetailMessage.ToggledFile({
								key: changedFileKey(file),
							}),
						}),
				})
			: View.text(""),
	);
}
