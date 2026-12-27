import { describe, expect, it } from "vitest";
import { computeGraphLayout } from "./lane-layout";
import {
	buildRowSvgGeometry,
	computeGraphColumnWidth,
	GRAPH_MERGE_RADIUS,
	GRAPH_NODE_RADIUS,
	GRAPH_STASH_SIZE,
	GRAPH_WORKING_COPY_RADIUS,
	laneColorVar,
	laneInkVar,
	laneX,
} from "./graph-svg";

describe("buildRowSvgGeometry", () => {
	it("builds prototype self-test Bezier curves, pass-through lines, and nodes", () => {
		const commits = [
			{ hash: "E", parents: ["B"], authorName: "Ada Lovelace" },
			{ hash: "D", parents: ["B", "C"], authorName: "Ada Lovelace" },
			{ hash: "C", parents: ["A"], authorName: "Grace Hopper" },
			{ hash: "B", parents: ["A"], authorName: "g-bastianelli" },
			{ hash: "A", parents: [], authorName: "Ada Lovelace" },
		];
		const layout = computeGraphLayout(commits);
		const geometries = layout.rows.map((row, idx) =>
			buildRowSvgGeometry(row, idx === 0, null),
		);

		// Row 0 (E): connector tick + mid->bot on lane 0 + commit circle "AL".
		expect(geometries[0]?.paths).toEqual([
			{
				d: `M0 15H${laneX(0) - GRAPH_NODE_RADIUS}`,
				lane: 0,
				variant: "connector",
			},
			{ d: `M${laneX(0)} 15V30`, lane: 0, variant: "lane" },
		]);
		expect(geometries[0]?.node).toEqual({
			kind: "commit",
			cx: laneX(0),
			cy: 15,
			r: GRAPH_NODE_RADIUS,
			lane: 0,
			initials: "AL",
			avatar: null,
		});

		// Row 1 (D, merge): pass-through lane 0, mid->bot on lane 1, Bezier merge-out to lane 2, hollow merge ring.
		expect(geometries[1]?.paths).toEqual([
			{ d: `M${laneX(0)} 0V30`, lane: 0, variant: "lane" },
			{ d: `M${laneX(1)} 15V30`, lane: 1, variant: "lane" },
			{
				d: `M${laneX(1)} 15H${laneX(2) - 15}Q${laneX(2)} 15 ${laneX(2)} 30`,
				lane: 2,
				variant: "lane",
			},
		]);
		expect(geometries[1]?.node).toEqual({
			kind: "merge",
			cx: laneX(1),
			cy: 15,
			r: GRAPH_MERGE_RADIUS,
			lane: 1,
		});

		// Row 3 (B): incoming branch from lane 1 turns left into lane 0.
		expect(geometries[3]?.paths).toEqual([
			{ d: `M${laneX(0)} 0V15`, lane: 0, variant: "lane" },
			{
				d: `M${laneX(1)} 0Q${laneX(1)} 15 ${laneX(1) - 15} 15H${laneX(0)}`,
				lane: 1,
				variant: "lane",
			},
			{ d: `M${laneX(2)} 0V30`, lane: 2, variant: "lane" },
			{ d: `M${laneX(0)} 15V30`, lane: 0, variant: "lane" },
		]);
		expect(geometries[3]?.node).toEqual({
			kind: "commit",
			cx: laneX(0),
			cy: 15,
			r: GRAPH_NODE_RADIUS,
			lane: 0,
			initials: "GB",
			avatar: null,
		});
	});

	it("renders dashed working-copy node and stash square geometry", () => {
		const layout = computeGraphLayout(
			[
				{ hash: "C", parents: ["B"], authorName: "Ada" },
				{ hash: "B", parents: [], authorName: "Ada" },
			],
			{
				workingCopy: { parentCommitHash: "B", changedFileCount: 2 },
				stashes: [
					{
						id: "stash@{0}",
						baseCommitHash: "B",
						message: "WIP",
						timestamp: 100,
					},
				],
			},
		);

		const stashRow = layout.rows[1]!;
		const stashGeom = buildRowSvgGeometry(stashRow, false, null);
		expect(stashGeom.node).toEqual({
			kind: "stash",
			x: laneX(1) - GRAPH_STASH_SIZE / 2,
			y: 15 - GRAPH_STASH_SIZE / 2,
			size: GRAPH_STASH_SIZE,
			rx: 4,
			lane: 1,
		});

		const wcRow = layout.rows[2]!;
		const wcGeom = buildRowSvgGeometry(wcRow, false, null);
		expect(wcGeom.node).toEqual({
			kind: "workingCopy",
			cx: laneX(0),
			cy: 15,
			r: GRAPH_WORKING_COPY_RADIUS,
		});
		// Pass-through in lane 0 already covers top->bot once without duplicating mid->bot.
		expect(wcGeom.paths).toEqual([
			{ d: `M${laneX(0)} 0V30`, lane: 0, variant: "lane" },
			{ d: `M${laneX(1)} 0V30`, lane: 1, variant: "lane" },
		]);
	});

	it("insets the author avatar in the commit circle, leaving a lane-colored ring", () => {
		const href = "https://avatars.githubusercontent.com/u/1?s=64&v=4";
		const [node] = computeGraphLayout([
			{ hash: "A", parents: [], authorName: "Ada Lovelace" },
		]).rows.map((row) => buildRowSvgGeometry(row, false, href).node);
		expect(node).toEqual({
			kind: "commit",
			cx: laneX(0),
			cy: 15,
			r: GRAPH_NODE_RADIUS,
			lane: 0,
			initials: "AL",
			avatar: {
				href,
				x: laneX(0) - 7.5,
				y: 7.5,
				size: 15,
			},
		});
	});

	it("computes column widths and cycles 10 theme lane CSS tokens", () => {
		expect(computeGraphColumnWidth(0)).toBe(56);
		expect(computeGraphColumnWidth(1)).toBe(56);
		expect(computeGraphColumnWidth(3)).toBe(72);
		expect(computeGraphColumnWidth(5)).toBe(116);
		expect(laneColorVar(0)).toBe("var(--color-lane-0)");
		expect(laneColorVar(12)).toBe("var(--color-lane-2)");
		expect(laneInkVar(19)).toBe("var(--color-lane-9-ink)");
	});
});
