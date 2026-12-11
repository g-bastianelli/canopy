import { describe, expect, it } from "vitest";
import type { RepositoryRefs } from "../ipc/bindings";
import {
	buildRefLabelsByCommit,
	formatAuthorInitials,
	formatCommitTimestamp,
	splitVisibleRefLabels,
} from "./ref-labels";

describe("buildRefLabelsByCommit", () => {
	it("groups a local branch and matching remote counterpart on the same commit (AC-009)", () => {
		const refs: RepositoryRefs = {
			head: {
				kind: "branch",
				name: "main",
				refName: "refs/heads/main",
				commit: "c1",
				isLossyName: false,
			},
			localBranches: [
				{
					name: "main",
					refName: "refs/heads/main",
					target: "c1",
					upstream: {
						refName: "refs/remotes/origin/main",
						shortName: "origin/main",
						remoteName: "origin",
						remoteRef: "refs/heads/main",
					},
					isLossyName: false,
				},
				{
					name: "feature/ui",
					refName: "refs/heads/feature/ui",
					target: "c2",
					upstream: null,
					isLossyName: false,
				},
			],
			remoteBranches: [
				{
					name: "origin/main",
					refName: "refs/remotes/origin/main",
					remote: "origin",
					branch: "main",
					target: "c1",
					isDefault: true,
					isLossyName: false,
				},
				{
					name: "upstream/main",
					refName: "refs/remotes/upstream/main",
					remote: "upstream",
					branch: "main",
					target: "c1",
					isDefault: false,
					isLossyName: false,
				},
				{
					name: "origin/renovate",
					refName: "refs/remotes/origin/renovate",
					remote: "origin",
					branch: "renovate",
					target: "c3",
					isDefault: false,
					isLossyName: false,
				},
			],
			tags: [
				{
					name: "v1.0.0",
					refName: "refs/tags/v1.0.0",
					target: "c1",
					isAnnotated: true,
				},
			],
		};

		const grouped = buildRefLabelsByCommit(refs);

		const c1Labels = grouped.get("c1") ?? [];
		expect(c1Labels.map((label) => [label.kind, label.name])).toEqual([
			["headBranch", "main"],
			["tag", "v1.0.0"],
		]);
		expect(c1Labels[0]?.kind === "headBranch" && c1Labels[0].hasRemote).toBe(
			true,
		);
		expect(
			c1Labels[0]?.kind === "headBranch"
				? c1Labels[0].remoteBranches.map((r) => r.name)
				: [],
		).toEqual(["origin/main", "upstream/main"]);

		const c2Labels = grouped.get("c2") ?? [];
		expect(c2Labels.map((label) => [label.kind, label.name])).toEqual([
			["localBranch", "feature/ui"],
		]);
		expect(c2Labels[0]?.kind === "localBranch" && c2Labels[0].hasRemote).toBe(
			false,
		);

		const c3Labels = grouped.get("c3") ?? [];
		expect(c3Labels.map((label) => [label.kind, label.name])).toEqual([
			["remoteBranch", "origin/renovate"],
		]);
		expect(
			c3Labels[0]?.kind === "remoteBranch" && c3Labels[0].hasLocalBranch,
		).toBe(false);

		const aheadRemoteRefs: RepositoryRefs = {
			head: {
				kind: "branch",
				name: "topic",
				refName: "refs/heads/topic",
				commit: "c2",
				isLossyName: false,
			},
			localBranches: [
				{
					name: "topic",
					refName: "refs/heads/topic",
					target: "c2",
					upstream: null,
					isLossyName: false,
				},
			],
			remoteBranches: [
				{
					name: "origin/topic",
					refName: "refs/remotes/origin/topic",
					remote: "origin",
					branch: "topic",
					target: "c1",
					isDefault: false,
					isLossyName: false,
				},
			],
			tags: [],
		};
		const c1Ahead = buildRefLabelsByCommit(aheadRemoteRefs).get("c1") ?? [];
		expect(
			c1Ahead[0]?.kind === "remoteBranch" && c1Ahead[0].hasLocalBranch,
		).toBe(true);
	});

	it("keeps detached HEAD distinct while grouping co-located local and remote branches", () => {
		const refs: RepositoryRefs = {
			head: { kind: "detached", commit: "c1" },
			localBranches: [
				{
					name: "release",
					refName: "refs/heads/release",
					target: "c1",
					upstream: {
						refName: "refs/remotes/origin/release-v1",
						shortName: "origin/release-v1",
						remoteName: "origin",
						remoteRef: "refs/heads/release-v1",
					},
					isLossyName: false,
				},
			],
			remoteBranches: [
				{
					name: "origin/release-v1",
					refName: "refs/remotes/origin/release-v1",
					remote: "origin",
					branch: "release-v1",
					target: "c1",
					isDefault: false,
					isLossyName: false,
				},
			],
			tags: [],
		};

		const c1Labels = buildRefLabelsByCommit(refs).get("c1") ?? [];
		expect(c1Labels.map((label) => [label.kind, label.name])).toEqual([
			["detachedHead", "HEAD"],
			["localBranch", "release"],
		]);
		expect(c1Labels[1]?.kind === "localBranch" && c1Labels[1].hasRemote).toBe(
			true,
		);
	});

	it("handles unborn HEAD without creating orphan labels", () => {
		const refs: RepositoryRefs = {
			head: { kind: "unborn", name: "main", refName: "refs/heads/main" },
			localBranches: [],
			remoteBranches: [],
			tags: [],
		};

		expect(buildRefLabelsByCommit(refs).size).toBe(0);
	});

	it("splits primary label and +N overflow list", () => {
		const refs: RepositoryRefs = {
			head: {
				kind: "branch",
				name: "main",
				refName: "refs/heads/main",
				commit: "c1",
				isLossyName: false,
			},
			localBranches: [
				{
					name: "main",
					refName: "refs/heads/main",
					target: "c1",
					upstream: null,
					isLossyName: false,
				},
				{
					name: "develop",
					refName: "refs/heads/develop",
					target: "c1",
					upstream: null,
					isLossyName: false,
				},
			],
			remoteBranches: [],
			tags: [
				{
					name: "v1.0.0",
					refName: "refs/tags/v1.0.0",
					target: "c1",
					isAnnotated: false,
				},
			],
		};

		const labels = buildRefLabelsByCommit(refs).get("c1") ?? [];
		const split = splitVisibleRefLabels(labels);
		expect(split.primary?.name).toBe("main");
		expect(split.overflow.map((label) => label.name)).toEqual([
			"develop",
			"v1.0.0",
		]);
	});

	it("prefers configured upstream matches over same-name fallback regardless of HEAD", () => {
		const remote = {
			name: "origin/stable",
			refName: "refs/remotes/origin/stable",
			remote: "origin",
			branch: "stable",
			target: "c1",
			isDefault: false,
			isLossyName: false,
		};
		const localBranches = [
			{
				name: "main",
				refName: "refs/heads/main",
				target: "c1",
				upstream: {
					refName: remote.refName,
					shortName: remote.name,
					remoteName: "origin",
					remoteRef: "refs/heads/stable",
				},
				isLossyName: false,
			},
			{
				name: "stable",
				refName: "refs/heads/stable",
				target: "c1",
				upstream: null,
				isLossyName: false,
			},
		];

		const withStableCheckedOut =
			buildRefLabelsByCommit({
				head: {
					kind: "branch",
					name: "stable",
					refName: "refs/heads/stable",
					commit: "c1",
					isLossyName: false,
				},
				localBranches,
				remoteBranches: [remote],
				tags: [],
			}).get("c1") ?? [];

		expect(
			withStableCheckedOut.map((l) => [
				l.name,
				"hasRemote" in l ? l.hasRemote : false,
			]),
		).toEqual([
			["stable", false],
			["main", true],
		]);
	});

	it("keeps lossy HEAD and colliding valid UTF-8 branch distinct using isLossyName", () => {
		const labels =
			buildRefLabelsByCommit({
				head: {
					kind: "branch",
					name: "f\uFFFDo",
					refName: "refs/heads/f\uFFFDo",
					commit: "c1",
					isLossyName: true,
				},
				localBranches: [
					{
						name: "f\uFFFDo",
						refName: "refs/heads/f\uFFFDo",
						target: "c1",
						upstream: null,
						isLossyName: false,
					},
					{
						name: "f\uFFFDo",
						refName: "refs/heads/f\uFFFDo",
						target: "c1",
						upstream: null,
						isLossyName: true,
					},
				],
				remoteBranches: [],
				tags: [],
			}).get("c1") ?? [];

		expect(
			labels.map((label) => [
				label.kind,
				label.name,
				"isLossyName" in label ? label.isLossyName : false,
			]),
		).toEqual([
			["headBranch", "f\uFFFDo", true],
			["localBranch", "f\uFFFDo", false],
		]);
	});

	it("excludes lossy local and HEAD names when marking remote branches as having a local branch", () => {
		const labels =
			buildRefLabelsByCommit({
				head: {
					kind: "branch",
					name: "f\uFFFDo",
					refName: "refs/heads/f\uFFFDo",
					commit: "c1",
					isLossyName: true,
				},
				localBranches: [
					{
						name: "other\uFFFD",
						refName: "refs/heads/other\uFFFD",
						target: "c1",
						upstream: null,
						isLossyName: true,
					},
				],
				remoteBranches: [
					{
						name: "origin/f\uFFFDo",
						refName: "refs/remotes/origin/f\uFFFDo",
						remote: "origin",
						branch: "f\uFFFDo",
						target: "c2",
						isDefault: false,
						isLossyName: false,
					},
					{
						name: "origin/other\uFFFD",
						refName: "refs/remotes/origin/other\uFFFD",
						remote: "origin",
						branch: "other\uFFFD",
						target: "c2",
						isDefault: false,
						isLossyName: false,
					},
				],
				tags: [],
			}).get("c2") ?? [];

		expect(labels).toHaveLength(2);
		expect(
			labels.map((label) =>
				label.kind === "remoteBranch" ? label.hasLocalBranch : null,
			),
		).toEqual([false, false]);
	});
});

describe("formatAuthorInitials", () => {
	it("matches prototype initials formatting and preserves non-BMP code points", () => {
		expect(formatAuthorInitials("Ada Lovelace")).toBe("AL");
		expect(formatAuthorInitials("g-bastianelli")).toBe("GB");
		expect(formatAuthorInitials("renovate[bot]")).toBe("R");
		expect(formatAuthorInitials("Ada 𐐀")).toBe("A𐐀");
		expect(formatAuthorInitials("")).toBe("?");
		expect(formatAuthorInitials("   ")).toBe("?");
	});
});

describe("formatCommitTimestamp", () => {
	it("formats unix timestamps in DD/MM/YY HH:MM tabular format", () => {
		const formatted = formatCommitTimestamp(1_733_600_000);
		expect(formatted).toMatch(/^\d{2}\/\d{2}\/\d{2} \d{2}:\d{2}$/u);
	});
});
