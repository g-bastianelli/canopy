export interface LayoutCommitInput {
	readonly hash: string;
	readonly parents: ReadonlyArray<string>;
}

interface WorkingCopyVirtualNode {
	readonly parentCommitHash: string | null;
	readonly changedFileCount: number;
}

interface StashVirtualNode {
	readonly id: string;
	readonly baseCommitHash: string;
	readonly message: string;
	readonly timestamp: number;
}

type GraphRowNode<TCommit extends LayoutCommitInput = LayoutCommitInput> =
	| { readonly kind: "commit"; readonly commit: TCommit }
	| {
			readonly kind: "workingCopy";
			readonly parentCommitHash: string | null;
			readonly changedFileCount: number;
	  }
	| {
			readonly kind: "stash";
			readonly stash: StashVirtualNode;
	  };

export interface GraphLayoutRow<
	TCommit extends LayoutCommitInput = LayoutCommitInput,
> {
	readonly rowIndex: number;
	readonly id: string;
	readonly node: GraphRowNode<TCommit>;
	readonly col: number;
	readonly before: ReadonlyArray<string | null>;
	readonly after: ReadonlyArray<string | null>;
	readonly parents: ReadonlyArray<string>;
}

export interface GraphLayoutOptions {
	readonly initialLanes?: ReadonlyArray<string | null>;
	readonly workingCopy?: WorkingCopyVirtualNode | null;
	readonly stashes?: ReadonlyArray<StashVirtualNode>;
	readonly startRowIndex?: number;
}

export interface GraphLayoutResult<
	TCommit extends LayoutCommitInput = LayoutCommitInput,
> {
	readonly rows: ReadonlyArray<GraphLayoutRow<TCommit>>;
	readonly endLanes: ReadonlyArray<string | null>;
	readonly maxLanes: number;
}

function allocateFreeLane(
	lanes: Array<string | null>,
	excludedLane?: number,
	minLane = 0,
): number {
	for (let i = minLane; i < lanes.length; i += 1) {
		if (lanes[i] === null && i !== excludedLane) {
			return i;
		}
	}
	while (lanes.length < minLane) {
		lanes.push(null);
	}
	do {
		lanes.push(null);
	} while (lanes.length - 1 === excludedLane);
	return lanes.length - 1;
}

function trimTrailingNullLanes(lanes: Array<string | null>): void {
	while (lanes.length > 0 && lanes.at(-1) === null) {
		lanes.pop();
	}
}

function indexStashesByBase(
	stashes: ReadonlyArray<StashVirtualNode> | undefined,
): Map<string, Array<StashVirtualNode>> {
	const map = new Map<string, Array<StashVirtualNode>>();
	if (stashes === undefined) {
		return map;
	}
	for (const stash of stashes) {
		const bucket = map.get(stash.baseCommitHash);
		if (bucket === undefined) {
			map.set(stash.baseCommitHash, [stash]);
		} else {
			bucket.push(stash);
		}
	}
	return map;
}

function emitVirtualNodeRow<TCommit extends LayoutCommitInput>(
	rows: Array<GraphLayoutRow<TCommit>>,
	lanes: Array<string | null>,
	id: string,
	node: GraphRowNode<TCommit>,
	col: number,
	before: ReadonlyArray<string | null>,
	parents: ReadonlyArray<string>,
	startRowIndex: number,
): number {
	trimTrailingNullLanes(lanes);
	const after = lanes.slice();
	rows.push({
		rowIndex: startRowIndex + rows.length,
		id,
		node,
		col,
		before,
		after,
		parents,
	});
	return Math.max(before.length, after.length, col + 1);
}

function placeWorkingCopyRow<TCommit extends LayoutCommitInput>(
	rows: Array<GraphLayoutRow<TCommit>>,
	lanes: Array<string | null>,
	workingCopy: WorkingCopyVirtualNode,
	startRowIndex: number,
	reservedLane?: number,
): number {
	const before = lanes.slice();
	if (workingCopy.parentCommitHash === null) {
		return emitVirtualNodeRow(
			rows,
			lanes,
			"working-copy",
			{
				kind: "workingCopy",
				parentCommitHash: null,
				changedFileCount: workingCopy.changedFileCount,
			},
			0,
			before,
			[],
			startRowIndex,
		);
	}
	const existingIndex =
		reservedLane !== undefined
			? reservedLane
			: lanes.indexOf(workingCopy.parentCommitHash);
	const col = existingIndex !== -1 ? existingIndex : allocateFreeLane(lanes);
	// Seat the working copy directly above HEAD in its lane so HEAD resolves into it below.
	lanes[col] = workingCopy.parentCommitHash;
	return emitVirtualNodeRow(
		rows,
		lanes,
		"working-copy",
		{
			kind: "workingCopy",
			parentCommitHash: workingCopy.parentCommitHash,
			changedFileCount: workingCopy.changedFileCount,
		},
		col,
		before,
		[workingCopy.parentCommitHash],
		startRowIndex,
	);
}

function placeStashRow<TCommit extends LayoutCommitInput>(
	rows: Array<GraphLayoutRow<TCommit>>,
	lanes: Array<string | null>,
	stash: StashVirtualNode,
	startRowIndex: number,
	reservedLane?: number,
	minLane = 0,
): number {
	const before = lanes.slice();
	// Place each stash as a branch tip whose only parent is its base commit (D11).
	const col = allocateFreeLane(lanes, reservedLane, minLane);
	lanes[col] = stash.baseCommitHash;
	return emitVirtualNodeRow(
		rows,
		lanes,
		`stash:${stash.id}`,
		{ kind: "stash", stash },
		col,
		before,
		[stash.baseCommitHash],
		startRowIndex,
	);
}

function placeCommitRow<TCommit extends LayoutCommitInput>(
	rows: Array<GraphLayoutRow<TCommit>>,
	lanes: Array<string | null>,
	commit: TCommit,
	startRowIndex: number,
): number {
	const before = lanes.slice();
	const expectedIndex = lanes.indexOf(commit.hash);
	const col = expectedIndex !== -1 ? expectedIndex : allocateFreeLane(lanes);
	for (let i = 0; i < lanes.length; i += 1) {
		if (lanes[i] === commit.hash) {
			lanes[i] = null;
		}
	}
	const firstParent = commit.parents[0] ?? null;
	lanes[col] = firstParent;
	for (let k = 1; k < commit.parents.length; k += 1) {
		const parentHash = commit.parents[k];
		if (parentHash !== undefined && !lanes.includes(parentHash)) {
			lanes[allocateFreeLane(lanes)] = parentHash;
		}
	}
	trimTrailingNullLanes(lanes);
	const after = lanes.slice();
	rows.push({
		rowIndex: startRowIndex + rows.length,
		id: commit.hash,
		node: { kind: "commit", commit },
		col,
		before,
		after,
		parents: commit.parents,
	});
	return Math.max(before.length, after.length, col + 1);
}

/**
 * Port of `layout()` in `docs/prototype/gitgraph.py` extended for D11 virtual nodes.
 * `lanes[i]` holds the commit hash expected further down in column `i`.
 */
export function computeGraphLayout<TCommit extends LayoutCommitInput>(
	commits: ReadonlyArray<TCommit>,
	options: GraphLayoutOptions = {},
): GraphLayoutResult<TCommit> {
	const lanes: Array<string | null> = options.initialLanes
		? options.initialLanes.slice()
		: [];
	const rows: Array<GraphLayoutRow<TCommit>> = [];
	const startRowIndex = options.startRowIndex ?? 0;
	const workingCopy = options.workingCopy ?? null;
	const stashesByBase = indexStashesByBase(options.stashes);

	let maxLanes = lanes.length;
	let workingCopyPlaced = false;

	if (
		commits.length === 0 &&
		workingCopy !== null &&
		workingCopy.parentCommitHash === null
	) {
		maxLanes = Math.max(
			maxLanes,
			placeWorkingCopyRow(rows, lanes, workingCopy, startRowIndex),
		);
		workingCopyPlaced = true;
	}

	for (const commit of commits) {
		const workingCopyForCommit =
			workingCopy !== null &&
			!workingCopyPlaced &&
			workingCopy.parentCommitHash === commit.hash
				? workingCopy
				: null;
		const stashesOnCommit = stashesByBase.get(commit.hash);
		let reservedHeadLane: number | undefined;
		let minStashLane = 0;
		if (
			workingCopyForCommit !== null &&
			stashesOnCommit !== undefined &&
			stashesOnCommit.length > 0
		) {
			const existingHeadLane = lanes.indexOf(commit.hash);
			if (existingHeadLane !== -1) {
				// Keep HEAD's incoming lane reserved for workingCopy and place stashes
				// to its right so lanes.indexOf(HEAD) stays on HEAD's own lane.
				reservedHeadLane = existingHeadLane;
				minStashLane = existingHeadLane + 1;
			} else {
				const firstNull = lanes.indexOf(null);
				reservedHeadLane = firstNull !== -1 ? firstNull : lanes.length;
			}
		}

		if (stashesOnCommit !== undefined) {
			for (const stash of stashesOnCommit) {
				maxLanes = Math.max(
					maxLanes,
					placeStashRow(
						rows,
						lanes,
						stash,
						startRowIndex,
						reservedHeadLane,
						minStashLane,
					),
				);
			}
		}

		if (workingCopyForCommit !== null) {
			maxLanes = Math.max(
				maxLanes,
				placeWorkingCopyRow(
					rows,
					lanes,
					workingCopyForCommit,
					startRowIndex,
					reservedHeadLane,
				),
			);
			workingCopyPlaced = true;
		}

		maxLanes = Math.max(
			maxLanes,
			placeCommitRow(rows, lanes, commit, startRowIndex),
		);
	}

	trimTrailingNullLanes(lanes);
	return {
		rows,
		endLanes: lanes,
		maxLanes,
	};
}

/**
 * Continues lane assignment across history pages starting from `previous.endLanes`.
 */
export function appendGraphLayoutPage<TCommit extends LayoutCommitInput>(
	previous: GraphLayoutResult<TCommit>,
	nextCommits: ReadonlyArray<TCommit>,
	options: Omit<GraphLayoutOptions, "initialLanes" | "startRowIndex"> = {},
): GraphLayoutResult<TCommit> {
	const appended = computeGraphLayout(nextCommits, {
		...options,
		initialLanes: previous.endLanes,
		startRowIndex: previous.rows.length,
	});
	return {
		rows: [...previous.rows, ...appended.rows],
		endLanes: appended.endLanes,
		maxLanes: Math.max(previous.maxLanes, appended.maxLanes),
	};
}
