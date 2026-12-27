import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { GraphCommit } from "../ipc/bindings";
import {
	buildRowSvgGeometry,
	GRAPH_ROW_HEIGHT,
	type GraphSvgNode,
	type GraphSvgPath,
	laneColorVar,
	laneInkVar,
} from "./graph-svg";
import type { GraphViewMessage } from "./graph-view-model";
import type { GraphLayoutRow } from "./lane-layout";

function assertNeverNode(value: never): never {
	throw new Error(`Unexpected graph SVG node: ${JSON.stringify(value)}`);
}

function renderSvgPath(
	h: Html.H<GraphViewMessage>,
	pathSpec: GraphSvgPath,
): View.Content<GraphViewMessage> {
	if (pathSpec.variant === "connector") {
		return h.path.attrs({
			d: pathSpec.d,
			stroke: laneColorVar(pathSpec.lane),
			"stroke-width": "1.5",
			opacity: "0.45",
		});
	}
	if (pathSpec.variant === "workingCopy") {
		return h.path.attrs({
			d: pathSpec.d,
			stroke: "var(--color-accent)",
			"stroke-dasharray": "3 3",
		});
	}
	return h.path.attrs({
		d: pathSpec.d,
		stroke: laneColorVar(pathSpec.lane),
	});
}

function renderSvgNode(
	h: Html.H<GraphViewMessage>,
	node: GraphSvgNode,
): View.Content<GraphViewMessage> {
	switch (node.kind) {
		case "commit": {
			return h.g.children(
				h.circle.attrs({
					cx: String(node.cx),
					cy: String(node.cy),
					r: String(node.r),
					fill: laneColorVar(node.lane),
				}),
				h.svgText
					.class("graph-node-initials")
					.attrs({
						x: String(node.cx),
						y: String(node.cy),
						dy: "0.35em",
						fill: laneInkVar(node.lane),
					})
					.children(node.initials),
				// Drawn over the initials: a missing image (Gravatar 404) leaves them visible.
				...(node.avatar === null
					? []
					: [
							h.image.class("graph-node-avatar").attrs({
								href: node.avatar.href,
								x: String(node.avatar.x),
								y: String(node.avatar.y),
								width: String(node.avatar.size),
								height: String(node.avatar.size),
								preserveAspectRatio: "xMidYMid slice",
								decoding: "async",
							}),
						]),
			);
		}
		case "merge": {
			return h.circle.attrs({
				cx: String(node.cx),
				cy: String(node.cy),
				r: String(node.r),
				fill: "var(--color-canvas)",
				stroke: laneColorVar(node.lane),
				"stroke-width": "2.5",
			});
		}
		case "workingCopy": {
			return h.circle.attrs({
				cx: String(node.cx),
				cy: String(node.cy),
				r: String(node.r),
				fill: "var(--color-canvas)",
				stroke: "var(--color-accent)",
				"stroke-width": "2",
				"stroke-dasharray": "3 2",
			});
		}
		case "stash": {
			return h.rect.attrs({
				x: String(node.x),
				y: String(node.y),
				width: String(node.size),
				height: String(node.size),
				rx: String(node.rx),
				fill: "var(--color-canvas)",
				stroke: laneColorVar(node.lane),
				"stroke-width": "2",
			});
		}
		default: {
			return assertNeverNode(node);
		}
	}
}

export function renderRowSvg(
	h: Html.H<GraphViewMessage>,
	row: GraphLayoutRow<GraphCommit>,
	hasRefs: boolean,
	graphColumnWidth: number,
	avatarUrl: string | null,
): View.Content<GraphViewMessage> {
	const geom = buildRowSvgGeometry(row, hasRefs, avatarUrl);
	return h.svg
		.class("graph-lane-svg")
		.attrs({
			width: String(graphColumnWidth),
			height: String(GRAPH_ROW_HEIGHT),
			viewBox: `0 0 ${graphColumnWidth} ${GRAPH_ROW_HEIGHT}`,
			"aria-hidden": "true",
		})
		.children(
			h.g
				.attrs({
					fill: "none",
					"stroke-width": "2",
					"stroke-linecap": "round",
				})
				.children(geom.paths.map((p) => renderSvgPath(h, p))),
			renderSvgNode(h, geom.node),
		);
}
