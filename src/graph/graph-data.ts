import { Schema } from "effect";
import type {
	GraphCommit,
	GraphSnapshot,
	HeadState,
	HistoryPage,
} from "../ipc/bindings";
import { buildWorktreeLabelsByCommit, type WorktreeLabel } from "../worktrees";
import {
	appendGraphLayoutPage,
	computeGraphLayout,
	type GraphLayoutRow,
} from "./lane-layout";
import { buildRefLabelsByCommit, type GraphRefLabel } from "./ref-labels";

export interface GraphData {
	readonly commits: ReadonlyArray<GraphCommit>;
	readonly commitHashes: ReadonlySet<string>;
	readonly rows: ReadonlyArray<GraphLayoutRow<GraphCommit>>;
	readonly endLanes: ReadonlyArray<string | null>;
	readonly maxLanes: number;
	readonly refLabelsByCommit: ReadonlyMap<string, ReadonlyArray<GraphRefLabel>>;
	readonly worktreeLabelsByCommit: ReadonlyMap<
		string,
		ReadonlyArray<WorktreeLabel>
	>;
	readonly head: HeadState;
	readonly hasMore: boolean;
	readonly nextOffset: number | null;
	readonly pageSize: number;
}

function isGraphData(value: unknown): value is GraphData {
	return (
		typeof value === "object" &&
		value !== null &&
		"commits" in value &&
		"rows" in value &&
		"refLabelsByCommit" in value &&
		"worktreeLabelsByCommit" in value &&
		"head" in value
	);
}

export const GraphDataSchema = Schema.declare<GraphData>(isGraphData);

export function buildInitialGraphData(snapshot: GraphSnapshot): GraphData {
	const layout = computeGraphLayout(snapshot.history.commits);
	const commitHashes = new Set(snapshot.history.commits.map((c) => c.hash));
	const refLabelsByCommit = buildRefLabelsByCommit(snapshot.refs);
	const worktreeLabelsByCommit = buildWorktreeLabelsByCommit(
		snapshot.worktrees,
		snapshot.refs,
	);
	return {
		commits: snapshot.history.commits,
		commitHashes,
		rows: layout.rows,
		endLanes: layout.endLanes,
		maxLanes: layout.maxLanes,
		refLabelsByCommit,
		worktreeLabelsByCommit,
		head: snapshot.refs.head,
		hasMore: snapshot.history.hasMore,
		nextOffset: snapshot.history.nextOffset,
		pageSize: snapshot.history.pageSize,
	};
}

export function applyNextPageLoaded(
	data: GraphData,
	page: HistoryPage,
): GraphData {
	const freshCommits = page.commits.filter(
		(commit) => !data.commitHashes.has(commit.hash),
	);
	const combinedCommits =
		freshCommits.length === 0
			? data.commits
			: [...data.commits, ...freshCommits];
	const commitHashes = new Set(data.commitHashes);
	for (const commit of freshCommits) {
		commitHashes.add(commit.hash);
	}
	const layout =
		freshCommits.length === 0
			? {
					rows: data.rows,
					endLanes: data.endLanes,
					maxLanes: data.maxLanes,
				}
			: appendGraphLayoutPage(
					{
						rows: data.rows,
						endLanes: data.endLanes,
						maxLanes: data.maxLanes,
					},
					freshCommits,
				);

	return {
		...data,
		commits: combinedCommits,
		commitHashes,
		rows: layout.rows,
		endLanes: layout.endLanes,
		maxLanes: layout.maxLanes,
		hasMore: page.hasMore,
		nextOffset: page.nextOffset,
		pageSize: page.pageSize,
	};
}
