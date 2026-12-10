import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { CommitDetail } from "../ipc/bindings";
import {
	CommitDetailMessage,
	type CommitDetailModel,
	formatCommitDateFull,
	formatCommitIsoDate,
	splitCommitMessage,
} from "./commit-detail-model";

function checkIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.attrs({
			viewBox: "0 0 16 16",
			width: "12",
			height: "12",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M3.2 8.4 6.4 11.6 12.8 4.8",
				stroke: "currentColor",
				"stroke-width": "1.7",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}

function arrowUpRightIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("commit-parent-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "11",
			height: "11",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M4.5 11.5 11.5 4.5M6 4.5h5.5V10",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}

export function renderCommitMetadataSection(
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
				h.div.class("commit-detail-fact-hash").children(
					h.div.class("commit-detail-hash-header").children(
						h.dt.children("Commit"),
						h.button
							.attr("type", "button")
							.class(
								"shell-button",
								"shell-button-ghost",
								"commit-copy-button",
								...(model.copyState === "copied"
									? ["commit-copy-button-copied"]
									: []),
							)
							.attrs({ "aria-label": "Copy full commit hash" })
							.on("click", CommitDetailMessage.ClickedCopyHash())
							.children(
								model.copyState === "copied" ? checkIcon(h) : View.text(""),
								model.copyState === "copied" ? "Copied" : "Copy",
							),
					),
					h.dd.children(
						h.code
							.class("commit-hash-full")
							.attrs({ "data-testid": "commit-full-hash" })
							.children(detail.hash),
					),
					model.copyState === "copied"
						? h.span
								.class("sr-only")
								.attrs({ role: "status", "aria-live": "polite" })
								.children("Commit hash copied to clipboard.")
						: View.text(""),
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
													title: `Jump to parent ${parentHash}`,
													"data-parent-hash": parentHash,
												})
												.on(
													"click",
													CommitDetailMessage.ClickedParentHash({
														hash: parentHash,
													}),
												)
												.children(arrowUpRightIcon(h), parentHash)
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
