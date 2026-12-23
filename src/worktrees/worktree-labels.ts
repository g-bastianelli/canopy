import { Schema } from "effect";
import type {
	RepositoryRefs,
	WorktreeDestination,
	WorktreeInfo,
} from "../ipc/bindings";

export interface WorktreeLabel {
	readonly key: string;
	readonly name: string;
	readonly path: string | null;
	readonly branch: string | null;
	readonly isDetached: boolean;
	readonly isMissing: boolean;
	readonly missingReason: string | null;
	readonly worktree: WorktreeInfo;
}

export const WorktreeDestinationSchema = Schema.declare<WorktreeDestination>(
	(value): value is WorktreeDestination =>
		value === "canopy" || value === "paradev",
);

export const WorktreeActivation = Schema.Struct({
	destination: WorktreeDestinationSchema,
	name: Schema.String,
	path: Schema.NullOr(Schema.String),
	isMissing: Schema.Boolean,
	missingReason: Schema.NullOr(Schema.String),
});
export type WorktreeActivation = typeof WorktreeActivation.Type;

export const WorktreeNotice = Schema.Struct({
	title: Schema.String,
	summary: Schema.String,
	path: Schema.NullOr(Schema.String),
	detail: Schema.NullOr(Schema.String),
});
export type WorktreeNotice = typeof WorktreeNotice.Type;

function resolveWorktreeCommit(
	worktree: WorktreeInfo,
	refs: RepositoryRefs,
): string | null {
	if (worktree.head !== null) {
		return worktree.head;
	}
	if (worktree.branchRef === null && worktree.branch === null) {
		return null;
	}
	const matchingBranch = refs.localBranches.find(
		(branch) =>
			(worktree.branchRef !== null && branch.refName === worktree.branchRef) ||
			(worktree.branch !== null && branch.name === worktree.branch),
	);
	return matchingBranch?.target ?? null;
}

/**
 * Indexes non-current, non-bare worktrees by commit hash so the branch graph can
 * label branches and detached commits checked out in other worktrees (AC-051, AC-054).
 */
export function buildWorktreeLabelsByCommit(
	worktrees: ReadonlyArray<WorktreeInfo>,
	refs: RepositoryRefs,
): ReadonlyMap<string, ReadonlyArray<WorktreeLabel>> {
	const result = new Map<string, Array<WorktreeLabel>>();

	for (const [index, worktree] of worktrees.entries()) {
		if (worktree.isCurrent || worktree.isBare) {
			continue;
		}
		const commit = resolveWorktreeCommit(worktree, refs);
		if (commit === null) {
			continue;
		}
		const label: WorktreeLabel = {
			key: `worktree:${worktree.path ?? worktree.branchRef ?? worktree.name}:${index}`,
			name: worktree.name,
			path: worktree.path,
			branch: worktree.branch,
			isDetached: worktree.isDetached,
			isMissing: worktree.isMissing,
			missingReason: worktree.missingReason,
			worktree,
		};
		const existing = result.get(commit);
		if (existing !== undefined) {
			existing.push(label);
		} else {
			result.set(commit, [label]);
		}
	}

	return result;
}

export function describeWorktreeLabelTitle(label: WorktreeLabel): string {
	const location = label.path ?? label.name;
	if (label.isMissing) {
		return `Missing worktree: ${label.name} (${location})`;
	}
	if (label.isDetached) {
		return `Detached worktree: ${label.name} (${location})`;
	}
	if (label.branch !== null) {
		return `Worktree: ${label.name} on ${label.branch} (${location})`;
	}
	return `Worktree: ${label.name} (${location})`;
}

export function describeMissingWorktree(input: {
	readonly name: string;
	readonly path: string | null;
	readonly reason: string | null;
}): WorktreeNotice {
	const detail =
		input.reason !== null && input.reason.trim().length > 0
			? input.reason.trim()
			: null;
	return {
		title: "Worktree folder is missing",
		summary: `The worktree folder "${input.name}" no longer exists, so nothing was opened.`,
		path: input.path,
		detail,
	};
}

export function describeUnresolvedWorktree(name: string): WorktreeNotice {
	return {
		title: "Worktree path unavailable",
		summary: `The worktree "${name}" has no checkout path to open.`,
		path: null,
		detail: null,
	};
}

export function toWorktreeActivation(
	label: WorktreeLabel,
	destination: WorktreeDestination,
): WorktreeActivation {
	return {
		destination,
		name: label.name,
		path: label.path,
		isMissing: label.isMissing,
		missingReason: label.missingReason,
	};
}
