import { Schema } from "effect";
import type {
	CommandError,
	GraphCommit,
	GraphSnapshot,
	HeadState,
	HistoryPage,
	StashEntry,
	WorkingCopyStatus,
} from "../ipc/bindings";
import {
	buildWorkingCopyVirtualNode,
	EMPTY_WORKING_COPY_STATUS,
	WORKING_COPY_ROW_ID,
} from "../working-copy";
import { buildWorktreeLabelsByCommit, type WorktreeLabel } from "../worktrees";
import { shouldLoadNextPage } from "./graph-viewport";
import {
	appendGraphLayoutPage,
	computeGraphLayout,
	type GraphLayoutRow,
} from "./lane-layout";
import { buildRefLabelsByCommit, type GraphRefLabel } from "./ref-labels";

export interface GraphData {
	readonly commits: ReadonlyArray<GraphCommit>;
	readonly commitHashes: ReadonlySet<string>;
	readonly stashes: ReadonlyArray<StashEntry>;
	readonly rows: ReadonlyArray<GraphLayoutRow<GraphCommit>>;
	readonly endLanes: ReadonlyArray<string | null>;
	readonly maxLanes: number;
	readonly refLabelsByCommit: ReadonlyMap<string, ReadonlyArray<GraphRefLabel>>;
	readonly worktreeLabelsByCommit: ReadonlyMap<
		string,
		ReadonlyArray<WorktreeLabel>
	>;
	readonly head: HeadState;
	readonly workingCopy: WorkingCopyStatus;
	readonly hasMore: boolean;
	readonly nextOffset: number | null;
	readonly pageSize: number;
}

function isGraphData(value: unknown): value is GraphData {
	return (
		typeof value === "object" &&
		value !== null &&
		"commits" in value &&
		"stashes" in value &&
		"rows" in value &&
		"refLabelsByCommit" in value &&
		"worktreeLabelsByCommit" in value &&
		"head" in value &&
		"workingCopy" in value
	);
}

export const GraphDataSchema = Schema.declare<GraphData>(isGraphData);

export function stashNodeId(
	stash: Pick<StashEntry, "hash" | "selector">,
): string {
	return stash.selector !== null
		? `${stash.selector}:${stash.hash}`
		: stash.hash;
}

function toStashVirtualNodes(stashes: ReadonlyArray<StashEntry>) {
	return stashes.map((stash) => ({
		id: stashNodeId(stash),
		baseCommitHash: stash.baseCommit,
		message: stash.message,
		timestamp: stash.timestamp,
	}));
}

export function buildInitialGraphData(
	snapshot: GraphSnapshot,
	workingCopy: WorkingCopyStatus = EMPTY_WORKING_COPY_STATUS,
): GraphData {
	const workingCopyNode = buildWorkingCopyVirtualNode(
		snapshot.refs.head,
		workingCopy,
	);
	const layout = computeGraphLayout(snapshot.history.commits, {
		workingCopy: workingCopyNode,
		stashes: toStashVirtualNodes(snapshot.stashes),
	});
	const commitHashes = new Set(snapshot.history.commits.map((c) => c.hash));
	const refLabelsByCommit = buildRefLabelsByCommit(snapshot.refs);
	const worktreeLabelsByCommit = buildWorktreeLabelsByCommit(
		snapshot.worktrees,
		snapshot.refs,
	);
	return {
		commits: snapshot.history.commits,
		commitHashes,
		stashes: snapshot.stashes,
		rows: layout.rows,
		endLanes: layout.endLanes,
		maxLanes: layout.maxLanes,
		refLabelsByCommit,
		worktreeLabelsByCommit,
		head: snapshot.refs.head,
		workingCopy,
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
	const hasWorkingCopyRow = data.rows.some(
		(row) => row.id === WORKING_COPY_ROW_ID,
	);
	const placedStashIds = new Set(
		data.rows.filter((row) => row.node.kind === "stash").map((row) => row.id),
	);
	const unplacedStashes = data.stashes.filter(
		(stash) => !placedStashIds.has(`stash:${stashNodeId(stash)}`),
	);
	const pendingWorkingCopy = hasWorkingCopyRow
		? null
		: buildWorkingCopyVirtualNode(data.head, data.workingCopy);
	const workingCopyOption =
		pendingWorkingCopy !== null && pendingWorkingCopy.parentCommitHash !== null
			? pendingWorkingCopy
			: null;
	const pageOptions = {
		...(workingCopyOption !== null ? { workingCopy: workingCopyOption } : {}),
		...(unplacedStashes.length > 0
			? { stashes: toStashVirtualNodes(unplacedStashes) }
			: {}),
	};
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
					pageOptions,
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

export function needsNextPage(model: {
	readonly phase: string;
	readonly data: GraphData | null;
	readonly reloading: boolean;
	readonly reloadError: CommandError | null;
	readonly scrollTop: number;
	readonly viewportHeight: number;
	readonly loadingNextPage: boolean;
	readonly nextPageError: CommandError | null;
	readonly blockedNextPageOffset: number | null;
}): number | null {
	if (
		model.phase !== "ready" ||
		model.data === null ||
		model.reloading ||
		model.reloadError !== null
	) {
		return null;
	}
	const nextOffset = model.data.nextOffset;
	if (
		nextOffset === null ||
		!shouldLoadNextPage({
			totalRows: model.data.rows.length,
			scrollTop: model.scrollTop,
			viewportHeight: model.viewportHeight,
			hasMore: model.data.hasMore,
			nextOffset,
			loadingNextPage: model.loadingNextPage,
			hasNextPageError:
				model.nextPageError !== null ||
				model.blockedNextPageOffset === nextOffset,
		})
	) {
		return null;
	}
	return nextOffset;
}
