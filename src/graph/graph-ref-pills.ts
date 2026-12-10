import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
	renderWorktreePill,
	toWorktreeActivation,
	type WorktreeLabel,
} from "../worktrees";
import { GraphViewMessage } from "./graph-view-model";
import { type GraphRefLabel, splitVisibleRefLabels } from "./ref-labels";

function assertNeverLabel(value: never): never {
	throw new Error(`Unexpected graph ref label: ${JSON.stringify(value)}`);
}

function cloudIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("ref-pill-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "12",
			height: "12",
			fill: "currentColor",
			"aria-hidden": "true",
		})
		.children(
			h.path.attr(
				"d",
				"M4.5 13a3.5 3.5 0 0 1-.4-7A4.5 4.5 0 0 1 12.8 6.5a3.25 3.25 0 0 1-.55 6.5z",
			),
		);
}

function tagIcon<Msg>(h: Html.H<Msg>) {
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
			h.path.attrs({
				d: "M2.5 2.5h4.7l5.8 5.8-4.7 4.7-5.8-5.8V2.5Z",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linejoin": "round",
			}),
			h.circle.attrs({ cx: "5.5", cy: "5.5", r: "1", fill: "currentColor" }),
		);
}

function detachedHeadIcon<Msg>(h: Html.H<Msg>) {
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
				cx: "8",
				cy: "8",
				r: "4.5",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-dasharray": "2.4 1.8",
			}),
		);
}

function describeLabelTitle(label: GraphRefLabel): string {
	switch (label.kind) {
		case "headBranch": {
			if (!label.hasRemote) {
				return `Current branch: ${label.name}`;
			}
			const remotes = label.remoteBranches.map((r) => r.name).join(", ");
			return `Current branch: ${label.name} (also on ${remotes})`;
		}
		case "detachedHead": {
			return `Detached HEAD at ${label.commit.slice(0, 7)}`;
		}
		case "localBranch": {
			if (!label.hasRemote) {
				return `Local branch: ${label.name}`;
			}
			const remotes = label.remoteBranches.map((r) => r.name).join(", ");
			return `Local branch: ${label.name} (also on ${remotes})`;
		}
		case "remoteBranch": {
			return `Remote branch: ${label.name}`;
		}
		case "tag": {
			return `Tag: ${label.name}`;
		}
		default: {
			return assertNeverLabel(label);
		}
	}
}

function renderPillName<Msg>(h: Html.H<Msg>, name: string) {
	const slashIndex = name.lastIndexOf("/");
	if (slashIndex <= 0 || slashIndex >= name.length - 1) {
		return h.span.class("ref-pill-text").children(name);
	}
	return h.span
		.class("ref-pill-text")
		.children(
			h.span.class("ref-pill-prefix").children(name.slice(0, slashIndex)),
			h.span.class("ref-pill-leaf").children(name.slice(slashIndex)),
		);
}

function renderRefPill(
	h: Html.H<GraphViewMessage>,
	label: GraphRefLabel,
): View.Content<GraphViewMessage> {
	const title = describeLabelTitle(label);
	switch (label.kind) {
		case "headBranch": {
			return h.span
				.key(label.key)
				.class("ref-pill", "ref-pill-head")
				.attrs({
					title,
					"data-ref-kind": "head",
					...(label.hasRemote ? { "data-has-remote": "true" } : {}),
				})
				.children(
					label.hasRemote ? cloudIcon(h) : View.text(""),
					renderPillName(h, label.name),
				);
		}
		case "detachedHead": {
			return h.span
				.key(label.key)
				.class("ref-pill", "ref-pill-detached")
				.attrs({ title, "data-ref-kind": "detached-head" })
				.children(detachedHeadIcon(h), renderPillName(h, label.name));
		}
		case "localBranch": {
			return h.span
				.key(label.key)
				.class("ref-pill", "ref-pill-local")
				.attrs({
					title,
					"data-ref-kind": "local",
					...(label.hasRemote ? { "data-has-remote": "true" } : {}),
				})
				.children(
					label.hasRemote ? cloudIcon(h) : View.text(""),
					renderPillName(h, label.name),
				);
		}
		case "remoteBranch": {
			return h.span
				.key(label.key)
				.class("ref-pill", "ref-pill-remote")
				.attrs({ title, "data-ref-kind": "remote" })
				.children(cloudIcon(h), renderPillName(h, label.name));
		}
		case "tag": {
			return h.span
				.key(label.key)
				.class("ref-pill", "ref-pill-tag")
				.attrs({ title, "data-ref-kind": "tag" })
				.children(tagIcon(h), renderPillName(h, label.name));
		}
		default: {
			return assertNeverLabel(label);
		}
	}
}

function renderWorktreeLabelPill(
	h: Html.H<GraphViewMessage>,
	worktree: WorktreeLabel,
): View.Content<GraphViewMessage> {
	return renderWorktreePill(h, worktree, {
		onActivate: GraphViewMessage.ClickedWorktree({
			worktree: toWorktreeActivation(worktree),
		}),
	});
}

export function renderRefsCell(
	h: Html.H<GraphViewMessage>,
	labels: ReadonlyArray<GraphRefLabel>,
	worktrees: ReadonlyArray<WorktreeLabel>,
	options: {
		readonly rowId: string;
		readonly openUpward: boolean;
		readonly isOverflowOpen: boolean;
	},
): View.Content<GraphViewMessage> {
	if (labels.length === 0 && worktrees.length === 0) {
		return h.div
			.class("graph-refs-cell")
			.attrs({ role: "gridcell" })
			.children("");
	}
	const { primary, overflow } = splitVisibleRefLabels(labels);
	const [primaryWorktree, ...overflowWorktrees] = worktrees;
	const overflowCount = overflow.length + overflowWorktrees.length;
	return h.div
		.class("graph-refs-cell")
		.attrs({ role: "gridcell" })
		.children(
			primary !== null ? renderRefPill(h, primary) : View.text(""),
			primaryWorktree !== undefined
				? renderWorktreeLabelPill(h, primaryWorktree)
				: View.text(""),
			overflowCount > 0
				? h.span
						.class(
							"ref-overflow",
							...(options.openUpward ? ["ref-overflow-up"] : []),
							...(options.isOverflowOpen ? ["ref-overflow-open"] : []),
						)
						.on(
							"pointerenter",
							GraphViewMessage.EnteredOverflow({ rowId: options.rowId }),
						)
						.on(
							"pointerleave",
							GraphViewMessage.LeftOverflow({ rowId: options.rowId }),
						)
						.children(
							h.button
								.attr("type", "button")
								.class("ref-pill", "ref-pill-more")
								.attrs({
									"aria-label": `${overflowCount} more refs`,
									"aria-expanded": `${options.isOverflowOpen}`,
								})
								.on(
									"click",
									GraphViewMessage.ToggledOverflow({ rowId: options.rowId }),
								)
								.on("keydown", () => undefined)
								.children(`+${overflowCount}`),
							h.div.class("ref-overflow-popover").children(
								h.div
									.class("ref-overflow-list")
									.attrs({ role: "group", "aria-label": "Additional refs" })
									.children(
										overflow.map((item) => renderRefPill(h, item)),
										overflowWorktrees.map((item) =>
											renderWorktreeLabelPill(h, item),
										),
									),
							),
						)
				: View.text(""),
		);
}
