import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import paradevIcon from "./paradev.png";
import {
	describeWorktreeLabelTitle,
	type WorktreeLabel,
	type WorktreeNotice,
} from "./worktree-labels";

function worktreeForkIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("ref-pill-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "11",
			height: "11",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.circle.attrs({
				cx: "4.5",
				cy: "3.5",
				r: "1.5",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.circle.attrs({
				cx: "11.5",
				cy: "5.5",
				r: "1.5",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.circle.attrs({
				cx: "4.5",
				cy: "12.5",
				r: "1.5",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.path.attrs({
				d: "M4.5 5v6M11.5 7v1.5a2 2 0 0 1-2 2h-5",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
			}),
		);
}

function warningTriangleIcon<Msg>(h: Html.H<Msg>, className: string) {
	return h.svg
		.class(className)
		.attrs({
			viewBox: "0 0 16 16",
			width: "12",
			height: "12",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M8 2.2 14.2 13.2H1.8L8 2.2Z",
				stroke: "currentColor",
				"stroke-width": "1.4",
				"stroke-linejoin": "round",
			}),
			h.path.attrs({
				d: "M8 6.2v3.3M8 11.4v.2",
				stroke: "currentColor",
				"stroke-width": "1.4",
				"stroke-linecap": "round",
			}),
		);
}

export function renderParadevButton<Msg>(
	h: Html.H<Msg>,
	label: WorktreeLabel,
	onOpen: Msg,
): View.Content<Msg> {
	const title = `Open in Paradev — ${describeWorktreeLabelTitle(label)}`;
	return h.button
		.key(`paradev:${label.key}`)
		.attr("type", "button")
		.class("paradev-button")
		.attrs({
			title,
			"aria-label": title,
			"data-worktree-name": label.name,
		})
		.on("click", onOpen)
		.on("keydown", () => undefined)
		.children(
			h.img.attrs({
				src: paradevIcon,
				alt: "",
				width: "16",
				height: "16",
				draggable: "false",
			}),
		);
}

export function renderWorktreePill<Msg>(
	h: Html.H<Msg>,
	label: WorktreeLabel,
	options: { readonly onActivate: Msg },
): View.Content<Msg> {
	const title = describeWorktreeLabelTitle(label);
	return (
		h.button
			.key(label.key)
			.attr("type", "button")
			.class(
				"ref-pill",
				"ref-pill-worktree",
				...(label.isMissing ? ["ref-pill-worktree-missing"] : []),
			)
			.attrs({
				title,
				"aria-label": title,
				"data-ref-kind": "worktree",
				"data-worktree-name": label.name,
				...(label.path !== null ? { "data-worktree-path": label.path } : {}),
				...(label.isMissing ? { "data-worktree-missing": "true" } : {}),
			})
			.on("click", options.onActivate)
			// Let Enter/Space activate the button instead of bubbling to the row handler.
			.on("keydown", () => undefined)
			.children(
				label.isMissing
					? warningTriangleIcon(h, "ref-pill-icon")
					: worktreeForkIcon(h),
				h.span.class("ref-pill-text").children(label.name),
				label.isMissing
					? h.span.class("ref-pill-worktree-badge").children("missing")
					: View.text(""),
			)
	);
}

export function renderWorktreeNotice<Msg>(
	h: Html.H<Msg>,
	notice: WorktreeNotice,
	onDismiss: Msg,
): View.Content<Msg> {
	return h.aside
		.class("worktree-notice")
		.attrs({ role: "status", "aria-live": "polite" })
		.children(
			h.div
				.class("worktree-notice-body")
				.children(
					h.div
						.class("worktree-notice-header")
						.children(
							warningTriangleIcon(h, "worktree-notice-icon"),
							h.strong.class("worktree-notice-title").children(notice.title),
						),
					h.p.class("worktree-notice-summary").children(notice.summary),
					notice.path !== null
						? h.p
								.class("worktree-notice-path")
								.attrs({ title: notice.path })
								.children(notice.path)
						: View.text(""),
					notice.detail !== null
						? h.p.class("worktree-notice-detail").children(notice.detail)
						: View.text(""),
				),
			h.div
				.class("worktree-notice-actions")
				.children(
					h.button
						.attr("type", "button")
						.class("shell-button", "shell-button-ghost")
						.on("click", onDismiss)
						.children("Dismiss"),
				),
		);
}
