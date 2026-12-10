import { type Mount, View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { renderCommandErrorNotice } from "../components";
import type { ChangedFile, CommitDetail } from "../ipc/bindings";
import {
	changedFileKey,
	CommitDetailMessage,
	type CommitDetailModel,
	formatCommitDateFull,
	formatCommitIsoDate,
	splitCommitMessage,
} from "./commit-detail-model";
import {
	formatDiffTitle,
	renderDiffView,
	renderFileStatusBadge,
} from "./diff-view";

function closeIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.attrs({
			viewBox: "0 0 16 16",
			width: "14",
			height: "14",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M4 4l8 8M12 4l-8 8",
				stroke: "currentColor",
				"stroke-width": "1.6",
				"stroke-linecap": "round",
			}),
		);
}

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
				.children(closeIcon(h)),
		);
}

function renderMetadataSection(
	h: Html.H<CommitDetailMessage>,
	detail: CommitDetail,
	model: CommitDetailModel,
	loadedCommitHashes: ReadonlySet<string>,
) {
	const { subject, body } = splitCommitMessage(detail.message);
	const formattedDate = formatCommitDateFull(detail.authorTimestamp);
	const isoDate = formatCommitIsoDate(detail.authorTimestamp);
	const authorLine =
		detail.authorEmail.length > 0
			? `${detail.authorName} <${detail.authorEmail}>`
			: detail.authorName;

	return h.section
		.class("commit-detail-meta-section")
		.attrs({ "aria-label": "Commit metadata" })
		.children(
			h.h2.class("commit-detail-subject").children(subject),
			body !== null
				? h.pre.class("commit-detail-body").children(body)
				: View.text(""),
			h.dl.class("commit-detail-facts").children(
				h.div
					.class("commit-detail-fact")
					.children(
						h.dt.children("Author"),
						h.dd.attrs({ title: authorLine }).children(authorLine),
					),
				h.div.class("commit-detail-fact").children(
					h.dt.children("Date"),
					h.dd.children(
						h.time
							.class("commit-detail-date")
							.attrs(isoDate !== null ? { dateTime: isoDate } : {})
							.children(formattedDate),
					),
				),
				h.div.class("commit-detail-fact").children(
					h.dt.children("Commit"),
					h.dd.class("commit-detail-hash-row").children(
						h.code
							.class("commit-hash-full")
							.attrs({ "data-testid": "commit-full-hash" })
							.children(detail.hash),
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost", "commit-copy-button")
							.attrs({ "aria-label": "Copy full commit hash" })
							.on("click", CommitDetailMessage.ClickedCopyHash())
							.children(model.copyState === "copied" ? "Copied" : "Copy"),
					),
				),
				model.copyState === "error" && model.copyError !== null
					? h.div
							.class("commit-copy-error")
							.attrs({ role: "alert" })
							.children(model.copyError.message)
					: View.text(""),
				h.div.class("commit-detail-fact").children(
					h.dt.children(detail.parents.length === 1 ? "Parent" : "Parents"),
					h.dd.class("commit-detail-parents").children(
						detail.parents.length === 0
							? h.span.class("commit-root-label").children("None (root commit)")
							: detail.parents.map((parentHash) =>
									loadedCommitHashes.has(parentHash)
										? h.button
												.key(parentHash)
												.attr("type", "button")
												.class("commit-parent-chip")
												.attrs({
													title: `Select parent ${parentHash}`,
													"data-parent-hash": parentHash,
												})
												.on(
													"click",
													CommitDetailMessage.ClickedParentHash({
														hash: parentHash,
													}),
												)
												.children(parentHash)
										: h.span
												.key(parentHash)
												.class("commit-parent-unavailable")
												.attrs({
													title:
														"Parent commit is outside the currently loaded graph history.",
													"data-parent-hash": parentHash,
												})
												.children(`${parentHash} (outside loaded history)`),
								),
					),
				),
			),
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
					h.span.class("commit-file-path").children(displayPath),
					file.isBinary
						? h.span.class("diff-binary-chip").children("BIN")
						: h.span
								.class("commit-file-stats")
								.children(
									file.additions !== null
										? h.span
												.class("diff-stat-add")
												.children(`+${file.additions}`)
										: View.text(""),
									file.deletions !== null
										? h.span
												.class("diff-stat-del")
												.children(`-${file.deletions}`)
										: View.text(""),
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
			return h.div
				.class("commit-diff-loading")
				.attrs({ role: "status", "aria-live": "polite" })
				.children(`Loading diff for ${name}\u2026`);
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
				? h.div
						.class("commit-detail-loading")
						.attrs({ role: "status", "aria-live": "polite" })
						.children(`Loading commit ${commitHash.slice(0, 7)}\u2026`)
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
									renderMetadataSection(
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
									renderDiffSection(h, model, diffMount),
								)
						: View.text(""),
		);
}
