import { describe, expect, it } from "vitest";
import type { RepositoryRefs, WorktreeInfo } from "../ipc/bindings";
import {
	buildWorktreeLabelsByCommit,
	describeMissingWorktree,
	describeUnresolvedWorktree,
	describeWorktreeLabelTitle,
	toWorktreeActivation,
} from "./worktree-labels";

function makeWorktree(overrides: Partial<WorktreeInfo>): WorktreeInfo {
	return {
		path: "/repos/wt-default",
		name: "wt-default",
		head: "1111111111111111111111111111111111111111",
		branch: "feat/default",
		branchRef: "refs/heads/feat/default",
		isDetached: false,
		isBare: false,
		isLocked: false,
		lockReason: null,
		isMissing: false,
		missingReason: null,
		isCurrent: false,
		...overrides,
	};
}

const sampleRefs: RepositoryRefs = {
	head: {
		kind: "branch",
		name: "main",
		refName: "refs/heads/main",
		commit: "0000000000000000000000000000000000000000",
		isLossyName: false,
	},
	localBranches: [
		{
			name: "feat/fallback",
			refName: "refs/heads/feat/fallback",
			target: "3333333333333333333333333333333333333333",
			upstream: null,
			isLossyName: false,
		},
	],
	remoteBranches: [],
	tags: [],
};

describe("buildWorktreeLabelsByCommit", () => {
	it("labels branch, detached, and missing worktrees while skipping current and bare worktrees", () => {
		const worktrees: ReadonlyArray<WorktreeInfo> = [
			makeWorktree({
				path: "/repos/canopy",
				name: "canopy",
				head: "0000000000000000000000000000000000000000",
				branch: "main",
				branchRef: "refs/heads/main",
				isCurrent: true,
			}),
			makeWorktree({
				path: "/repos/bare.git",
				name: "bare.git",
				head: null,
				branch: null,
				branchRef: null,
				isBare: true,
			}),
			makeWorktree({
				path: "/repos/wt-feature",
				name: "wt-feature",
				head: "1111111111111111111111111111111111111111",
				branch: "feat/ui",
				branchRef: "refs/heads/feat/ui",
			}),
			makeWorktree({
				path: "/repos/wt-detached",
				name: "wt-detached",
				head: "2222222222222222222222222222222222222222",
				branch: null,
				branchRef: null,
				isDetached: true,
			}),
			makeWorktree({
				path: "/repos/wt-fallback",
				name: "wt-fallback",
				head: null,
				branch: "feat/fallback",
				branchRef: "refs/heads/feat/fallback",
			}),
			makeWorktree({
				path: "/repos/wt-missing",
				name: "wt-missing",
				head: "1111111111111111111111111111111111111111",
				branch: "feat/gone",
				branchRef: "refs/heads/feat/gone",
				isMissing: true,
				missingReason: "gitdir file points to non-existent location",
			}),
		];

		const byCommit = buildWorktreeLabelsByCommit(worktrees, sampleRefs);
		expect(byCommit.has("0000000000000000000000000000000000000000")).toBe(
			false,
		);

		const commit1 =
			byCommit.get("1111111111111111111111111111111111111111") ?? [];
		expect(commit1.map((l) => [l.name, l.isMissing])).toEqual([
			["wt-feature", false],
			["wt-missing", true],
		]);
		expect(describeWorktreeLabelTitle(commit1[0]!)).toContain(
			"Worktree: wt-feature on feat/ui",
		);
		expect(describeWorktreeLabelTitle(commit1[1]!)).toContain(
			"Missing worktree: wt-missing",
		);

		const commit2 =
			byCommit.get("2222222222222222222222222222222222222222") ?? [];
		expect(commit2.map((l) => [l.name, l.isDetached])).toEqual([
			["wt-detached", true],
		]);
		expect(describeWorktreeLabelTitle(commit2[0]!)).toContain(
			"Detached worktree: wt-detached",
		);

		const commit3 =
			byCommit.get("3333333333333333333333333333333333333333") ?? [];
		expect(commit3.map((l) => l.name)).toEqual(["wt-fallback"]);

		expect(toWorktreeActivation(commit1[1]!, "canopy")).toEqual({
			destination: "canopy",
			name: "wt-missing",
			path: "/repos/wt-missing",
			isMissing: true,
			missingReason: "gitdir file points to non-existent location",
		});
	});

	it("formats missing and unresolved worktree notices", () => {
		expect(
			describeMissingWorktree({
				name: "wt-gone",
				path: "/repos/wt-gone",
				reason: "  gitdir file points to non-existent location  ",
			}),
		).toEqual({
			title: "Worktree folder is missing",
			summary:
				'The worktree folder "wt-gone" no longer exists, so nothing was opened.',
			path: "/repos/wt-gone",
			detail: "gitdir file points to non-existent location",
		});

		expect(describeUnresolvedWorktree("primary")).toEqual({
			title: "Worktree path unavailable",
			summary: 'The worktree "primary" has no checkout path to open.',
			path: null,
			detail: null,
		});
	});
});
