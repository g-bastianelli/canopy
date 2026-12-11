import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { BranchPullRequestBadge, PullRequestState } from "../ipc/bindings";

function assertNeverPrState(value: never): never {
	throw new Error(`Unexpected pull request state: ${JSON.stringify(value)}`);
}

function formatPullRequestStateLabel(state: PullRequestState): string {
	switch (state) {
		case "open": {
			return "Open";
		}
		case "draft": {
			return "Draft";
		}
		case "merged": {
			return "Merged";
		}
		case "closed": {
			return "Closed";
		}
		default: {
			return assertNeverPrState(state);
		}
	}
}

function prOpenIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("pr-badge-icon")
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
				cx: "4.5",
				cy: "12.5",
				r: "1.5",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.circle.attrs({
				cx: "11.5",
				cy: "12.5",
				r: "1.5",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.path.attrs({
				d: "M4.5 5v6M8.5 3.5H10a1.5 1.5 0 0 1 1.5 1.5v6",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
			}),
		);
}

function prDraftIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("pr-badge-icon")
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
				cx: "4.5",
				cy: "12.5",
				r: "1.5",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.circle.attrs({
				cx: "11.5",
				cy: "12.5",
				r: "1.5",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-dasharray": "1.5 1.5",
			}),
			h.path.attrs({
				d: "M4.5 5v6M11.5 6v5",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
				"stroke-dasharray": "1.5 2",
			}),
		);
}

function prMergedIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("pr-badge-icon")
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
				cx: "4.5",
				cy: "12.5",
				r: "1.5",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.circle.attrs({
				cx: "11.5",
				cy: "11.5",
				r: "1.5",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.path.attrs({
				d: "M4.5 5v6M4.5 5c0 3 2.5 5.5 5.5 6.2",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
			}),
		);
}

function prClosedIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("pr-badge-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "11",
			height: "11",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.circle.attrs({
				cx: "8",
				cy: "8",
				r: "5.5",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.path.attrs({
				d: "M5.8 5.8 10.2 10.2M10.2 5.8 5.8 10.2",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
			}),
		);
}

function trashCleanupIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("pr-cleanup-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "11",
			height: "11",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M3.2 4.5h9.6M6 4.5V3.1c0-.3.3-.6.6-.6h2.8c.3 0 .6.3.6.6v1.4M4.8 4.5l.6 8.3c0 .4.3.7.7.7h3.8c.4 0 .7-.3.7-.7l.6-8.3",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}

function renderPullRequestStateIcon<Msg>(
	h: Html.H<Msg>,
	state: PullRequestState,
): View.Content<Msg> {
	switch (state) {
		case "open": {
			return prOpenIcon(h);
		}
		case "draft": {
			return prDraftIcon(h);
		}
		case "merged": {
			return prMergedIcon(h);
		}
		case "closed": {
			return prClosedIcon(h);
		}
		default: {
			return assertNeverPrState(state);
		}
	}
}

export function renderPullRequestBadge<Msg>(
	h: Html.H<Msg>,
	badge: BranchPullRequestBadge,
	options: {
		readonly onOpenUrl: Msg;
	},
): View.Content<Msg> {
	const stateLabel = formatPullRequestStateLabel(badge.state);
	const accessibleLabel = `Pull request #${badge.number} (${stateLabel}) — Open on GitHub`;
	return (
		h.button
			.key(`pr:${badge.number}:${badge.state}`)
			.attr("type", "button")
			.class("pr-badge", `pr-badge-${badge.state}`)
			.attrs({
				title: accessibleLabel,
				"aria-label": accessibleLabel,
				"data-pr-number": String(badge.number),
				"data-pr-state": badge.state,
				"data-pr-url": badge.url,
			})
			.on("click", options.onOpenUrl)
			// Keep Enter/Space focused on the badge button rather than bubbling to row navigation.
			.on("keydown", () => undefined)
			.children(
				renderPullRequestStateIcon(h, badge.state),
				h.span.class("pr-badge-number").children(`#${badge.number}`),
				h.span.class("pr-badge-state").children(stateLabel),
			)
	);
}

export function renderMergedBranchCleanupButton<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly branchName: string;
		readonly busy: boolean;
		readonly busyReason: string | undefined;
		readonly onDeleteBranch: Msg;
	},
): View.Content<Msg> {
	const label = `Delete ${options.branchName}`;
	const title =
		options.busy && options.busyReason !== undefined
			? options.busyReason
			: `${label} (pull request merged)`;
	return (
		h.button
			.key(`pr-cleanup:${options.branchName}`)
			.attr("type", "button")
			.class("pr-cleanup-button")
			.attrs({
				title,
				"aria-label": label,
				"data-pr-cleanup-branch": options.branchName,
			})
			.disabled(options.busy)
			.on("click", options.onDeleteBranch)
			// Keep Enter/Space focused on the cleanup button rather than bubbling to the graph row.
			.on("keydown", () => undefined)
			.children(
				trashCleanupIcon(h),
				h.span.class("pr-cleanup-text").children("Delete"),
				h.span.class("sr-only").children(` ${options.branchName}`),
			)
	);
}
