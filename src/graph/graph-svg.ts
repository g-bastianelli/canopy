import type { GraphLayoutRow, LayoutCommitInput } from "./lane-layout";
import { formatAuthorInitials } from "./ref-labels";

export const GRAPH_ROW_HEIGHT = 30;
const GRAPH_LANE_WIDTH = 22;
const GRAPH_LANE_PAD = 14;
const GRAPH_CURVE_RADIUS = 15;
export const GRAPH_NODE_RADIUS = 9;
const GRAPH_AVATAR_RING = 1.5;
export const GRAPH_MERGE_RADIUS = 5.5;
export const GRAPH_WORKING_COPY_RADIUS = 7.5;
export const GRAPH_STASH_SIZE = 15;
const GRAPH_STASH_RX = 4;
const GRAPH_MIN_COLUMN_WIDTH = 56;
const GRAPH_LANE_PALETTE_SIZE = 10;

export interface GraphSvgPath {
	readonly d: string;
	readonly lane: number;
	readonly variant: "lane" | "connector" | "workingCopy";
}

export type GraphSvgNode =
	| {
			readonly kind: "commit";
			readonly cx: number;
			readonly cy: number;
			readonly r: number;
			readonly lane: number;
			readonly initials: string;
			readonly avatar: GraphSvgAvatar | null;
	  }
	| {
			readonly kind: "merge";
			readonly cx: number;
			readonly cy: number;
			readonly r: number;
			readonly lane: number;
	  }
	| {
			readonly kind: "workingCopy";
			readonly cx: number;
			readonly cy: number;
			readonly r: number;
	  }
	| {
			readonly kind: "stash";
			readonly x: number;
			readonly y: number;
			readonly size: number;
			readonly rx: number;
			readonly lane: number;
	  };

/** Square image box inset in the commit circle, leaving a lane-colored ring. */
interface GraphSvgAvatar {
	readonly href: string;
	readonly x: number;
	readonly y: number;
	readonly size: number;
}

export interface RowSvgGeometry {
	readonly paths: ReadonlyArray<GraphSvgPath>;
	readonly node: GraphSvgNode;
}

export interface GraphCommitVisualInput extends LayoutCommitInput {
	readonly authorName: string;
}

export function laneX(lane: number): number {
	return GRAPH_LANE_PAD + lane * GRAPH_LANE_WIDTH;
}

export function laneColorVar(lane: number): string {
	return `var(--color-lane-${lane % GRAPH_LANE_PALETTE_SIZE})`;
}

export function laneInkVar(lane: number): string {
	return `var(--color-lane-${lane % GRAPH_LANE_PALETTE_SIZE}-ink)`;
}

export function computeGraphColumnWidth(maxLanes: number): number {
	const effectiveLanes = Math.max(1, maxLanes);
	return Math.max(
		GRAPH_MIN_COLUMN_WIDTH,
		GRAPH_LANE_PAD * 2 + GRAPH_LANE_WIDTH * (effectiveLanes - 1),
	);
}

function assertNever(value: never): never {
	throw new Error(`Unexpected graph row node: ${JSON.stringify(value)}`);
}

function nodeLeftEdge(
	cx: number,
	row: GraphLayoutRow<GraphCommitVisualInput>,
): number {
	switch (row.node.kind) {
		case "commit": {
			return row.parents.length > 1
				? cx - GRAPH_MERGE_RADIUS
				: cx - GRAPH_NODE_RADIUS;
		}
		case "workingCopy": {
			return cx - GRAPH_WORKING_COPY_RADIUS;
		}
		case "stash": {
			return cx - GRAPH_STASH_SIZE / 2;
		}
		default: {
			return assertNever(row.node);
		}
	}
}

/**
 * Computes row-local SVG paths (y in [0, 30]) matching `draw()` in
 * `docs/prototype/gitgraph.py` so virtualized rows render independently.
 */
export function buildRowSvgGeometry(
	row: GraphLayoutRow<GraphCommitVisualInput>,
	hasRefs: boolean,
	avatarUrl: string | null,
): RowSvgGeometry {
	const top = 0;
	const mid = GRAPH_CURVE_RADIUS;
	const bot = GRAPH_ROW_HEIGHT;
	const col = row.col;
	const cx = laneX(col);
	const paths: Array<GraphSvgPath> = [];

	if (hasRefs) {
		const endX = nodeLeftEdge(cx, row);
		if (endX > 0) {
			paths.push({
				d: `M0 ${mid}H${endX}`,
				lane: col,
				variant: "connector",
			});
		}
	}

	const expectedInRow =
		row.node.kind === "commit" ? row.node.commit.hash : null;
	for (let i = 0; i < row.before.length; i += 1) {
		const target = row.before[i];
		if (target === null || target === undefined) {
			continue;
		}
		const xi = laneX(i);
		if (expectedInRow === null || target !== expectedInRow) {
			paths.push({ d: `M${xi} ${top}V${bot}`, lane: i, variant: "lane" });
		} else if (i === col) {
			paths.push({ d: `M${cx} ${top}V${mid}`, lane: i, variant: "lane" });
		} else {
			const sign = cx > xi ? 1 : -1;
			paths.push({
				d: `M${xi} ${top}Q${xi} ${mid} ${xi + sign * GRAPH_CURVE_RADIUS} ${mid}H${cx}`,
				lane: i,
				variant: "lane",
			});
		}
	}

	for (let k = 0; k < row.parents.length; k += 1) {
		const parent = row.parents[k];
		if (parent === undefined) {
			continue;
		}
		if (row.node.kind === "workingCopy" && row.before[col] === parent) {
			// Pass-through loop already emitted top-to-bottom stroke in `col`.
			continue;
		}
		const targetLane = k === 0 ? col : row.after.indexOf(parent);
		if (targetLane === -1) {
			continue;
		}
		if (targetLane === col) {
			paths.push({
				d: `M${cx} ${mid}V${bot}`,
				lane: col,
				variant: row.node.kind === "workingCopy" ? "workingCopy" : "lane",
			});
		} else {
			const xj = laneX(targetLane);
			const sign = xj > cx ? 1 : -1;
			paths.push({
				d: `M${cx} ${mid}H${xj - sign * GRAPH_CURVE_RADIUS}Q${xj} ${mid} ${xj} ${bot}`,
				lane: targetLane,
				variant: "lane",
			});
		}
	}

	return {
		paths,
		node: buildRowNodeGeometry(row, cx, mid, avatarUrl),
	};
}

function buildAvatarBox(href: string, cx: number, cy: number): GraphSvgAvatar {
	const radius = GRAPH_NODE_RADIUS - GRAPH_AVATAR_RING;
	return { href, x: cx - radius, y: cy - radius, size: radius * 2 };
}

function buildRowNodeGeometry(
	row: GraphLayoutRow<GraphCommitVisualInput>,
	cx: number,
	cy: number,
	avatarUrl: string | null,
): GraphSvgNode {
	switch (row.node.kind) {
		case "commit": {
			if (row.parents.length > 1) {
				return {
					kind: "merge",
					cx,
					cy,
					r: GRAPH_MERGE_RADIUS,
					lane: row.col,
				};
			}
			return {
				kind: "commit",
				cx,
				cy,
				r: GRAPH_NODE_RADIUS,
				lane: row.col,
				initials: formatAuthorInitials(row.node.commit.authorName),
				avatar: avatarUrl === null ? null : buildAvatarBox(avatarUrl, cx, cy),
			};
		}
		case "workingCopy": {
			return {
				kind: "workingCopy",
				cx,
				cy,
				r: GRAPH_WORKING_COPY_RADIUS,
			};
		}
		case "stash": {
			const half = GRAPH_STASH_SIZE / 2;
			return {
				kind: "stash",
				x: cx - half,
				y: cy - half,
				size: GRAPH_STASH_SIZE,
				rx: GRAPH_STASH_RX,
				lane: row.col,
			};
		}
		default: {
			return assertNever(row.node);
		}
	}
}
