import type {
	LocalBranchRef,
	RemoteBranchRef,
	RepositoryRefs,
	TagRef,
} from "../ipc/bindings";

export type GraphRefLabel =
	| {
			readonly kind: "headBranch";
			readonly key: string;
			readonly name: string;
			readonly isLossyName: boolean;
			readonly localBranch: LocalBranchRef | null;
			readonly remoteBranches: ReadonlyArray<RemoteBranchRef>;
			readonly hasRemote: boolean;
	  }
	| {
			readonly kind: "detachedHead";
			readonly key: string;
			readonly name: "HEAD";
			readonly commit: string;
	  }
	| {
			readonly kind: "localBranch";
			readonly key: string;
			readonly name: string;
			readonly isLossyName: boolean;
			readonly localBranch: LocalBranchRef;
			readonly remoteBranches: ReadonlyArray<RemoteBranchRef>;
			readonly hasRemote: boolean;
	  }
	| {
			readonly kind: "remoteBranch";
			readonly key: string;
			readonly name: string;
			readonly remoteBranch: RemoteBranchRef;
			readonly hasLocalBranch: boolean;
	  }
	| {
			readonly kind: "tag";
			readonly key: string;
			readonly name: string;
			readonly tag: TagRef;
	  };

interface CommitRefBucket {
	readonly locals: Array<LocalBranchRef>;
	readonly remotes: Array<RemoteBranchRef>;
	readonly tags: Array<TagRef>;
}

function getOrCreateBucket(
	buckets: Map<string, CommitRefBucket>,
	commit: string,
): CommitRefBucket {
	const existing = buckets.get(commit);
	if (existing !== undefined) {
		return existing;
	}
	const created: CommitRefBucket = { locals: [], remotes: [], tags: [] };
	buckets.set(commit, created);
	return created;
}

interface BranchCandidate {
	readonly key: string;
	readonly name: string;
	readonly isHead: boolean;
	readonly isLossyName: boolean;
	readonly localBranch: LocalBranchRef | null;
}

function collectBranchCandidates(
	commit: string,
	refs: RepositoryRefs,
	locals: ReadonlyArray<LocalBranchRef>,
): ReadonlyArray<BranchCandidate> {
	const candidates: Array<BranchCandidate> = [];
	const headBranch =
		refs.head.kind === "branch" && refs.head.commit === commit
			? refs.head
			: null;
	const headLocal =
		headBranch !== null
			? (locals.find(
					(branch) =>
						branch.refName === headBranch.refName &&
						branch.isLossyName === headBranch.isLossyName,
				) ?? null)
			: null;
	if (headBranch !== null) {
		candidates.push({
			key: `head:${headBranch.refName}${headBranch.isLossyName ? ":lossy" : ""}`,
			name: headBranch.name,
			isHead: true,
			isLossyName: headBranch.isLossyName,
			localBranch: headLocal,
		});
	}
	for (const local of locals) {
		if (local !== headLocal) {
			candidates.push({
				key: `local:${local.refName}${local.isLossyName ? ":lossy" : ""}`,
				name: local.name,
				isHead: false,
				isLossyName: local.isLossyName,
				localBranch: local,
			});
		}
	}
	return candidates;
}

function groupRemotesByCandidate(
	candidates: ReadonlyArray<BranchCandidate>,
	remotes: ReadonlyArray<RemoteBranchRef>,
): {
	readonly matchedByCandidate: ReadonlyMap<
		string,
		ReadonlyArray<RemoteBranchRef>
	>;
	readonly unmatchedRemotes: ReadonlyArray<RemoteBranchRef>;
} {
	const remaining = new Set(remotes);
	const matchedByCandidate = new Map<string, Array<RemoteBranchRef>>();
	for (const candidate of candidates) {
		const matched: Array<RemoteBranchRef> = [];
		const upstreamRef = candidate.localBranch?.upstream?.refName;
		if (upstreamRef !== undefined) {
			for (const remote of Array.from(remaining)) {
				if (remote.refName === upstreamRef) {
					matched.push(remote);
					remaining.delete(remote);
				}
			}
		}
		matchedByCandidate.set(candidate.key, matched);
	}
	for (const candidate of candidates) {
		const matched = matchedByCandidate.get(candidate.key) ?? [];
		for (const remote of Array.from(remaining)) {
			if (remote.branch === candidate.name) {
				matched.push(remote);
				remaining.delete(remote);
			}
		}
	}
	return {
		matchedByCandidate,
		unmatchedRemotes: Array.from(remaining),
	};
}

function buildLabelsForCommit(
	commit: string,
	refs: RepositoryRefs,
	bucket: CommitRefBucket,
	localBranchNames: ReadonlySet<string>,
): ReadonlyArray<GraphRefLabel> {
	const labels: Array<GraphRefLabel> = [];
	const candidates = collectBranchCandidates(commit, refs, bucket.locals);
	const { matchedByCandidate, unmatchedRemotes } = groupRemotesByCandidate(
		candidates,
		bucket.remotes,
	);

	if (refs.head.kind === "detached" && refs.head.commit === commit) {
		labels.push({
			kind: "detachedHead",
			key: `head:detached:${commit}`,
			name: "HEAD",
			commit,
		});
	}

	for (const candidate of candidates) {
		const remoteBranches = matchedByCandidate.get(candidate.key) ?? [];
		if (candidate.isHead) {
			labels.push({
				kind: "headBranch",
				key: candidate.key,
				name: candidate.name,
				isLossyName: candidate.isLossyName,
				localBranch: candidate.localBranch,
				remoteBranches,
				hasRemote: remoteBranches.length > 0,
			});
		} else if (candidate.localBranch !== null) {
			labels.push({
				kind: "localBranch",
				key: candidate.key,
				name: candidate.name,
				isLossyName: candidate.isLossyName,
				localBranch: candidate.localBranch,
				remoteBranches,
				hasRemote: remoteBranches.length > 0,
			});
		}
	}

	for (const remote of unmatchedRemotes) {
		labels.push({
			kind: "remoteBranch",
			key: `remote:${remote.refName}`,
			name: remote.name,
			remoteBranch: remote,
			hasLocalBranch: localBranchNames.has(remote.branch),
		});
	}

	for (const tag of bucket.tags) {
		labels.push({
			kind: "tag",
			key: `tag:${tag.refName}`,
			name: tag.name,
			tag,
		});
	}

	return labels;
}

/**
 * Groups refs per commit following `pills()` in `docs/prototype/gitgraph.py`
 * and AC-009: local branches share one label with matching remote counterparts.
 */
export function buildRefLabelsByCommit(
	refs: RepositoryRefs,
): ReadonlyMap<string, ReadonlyArray<GraphRefLabel>> {
	const buckets = new Map<string, CommitRefBucket>();
	const localBranchNames = new Set(
		refs.localBranches
			.filter((branch) => !branch.isLossyName)
			.map((branch) => branch.name),
	);
	if (refs.head.kind === "branch" && !refs.head.isLossyName) {
		localBranchNames.add(refs.head.name);
	}

	for (const branch of refs.localBranches) {
		getOrCreateBucket(buckets, branch.target).locals.push(branch);
	}
	for (const remote of refs.remoteBranches) {
		getOrCreateBucket(buckets, remote.target).remotes.push(remote);
	}
	for (const tag of refs.tags) {
		getOrCreateBucket(buckets, tag.target).tags.push(tag);
	}
	if (refs.head.kind === "branch" || refs.head.kind === "detached") {
		getOrCreateBucket(buckets, refs.head.commit);
	}

	const result = new Map<string, ReadonlyArray<GraphRefLabel>>();
	for (const [commit, bucket] of buckets) {
		const labels = buildLabelsForCommit(commit, refs, bucket, localBranchNames);
		if (labels.length > 0) {
			result.set(commit, labels);
		}
	}
	return result;
}

export function splitVisibleRefLabels(labels: ReadonlyArray<GraphRefLabel>): {
	readonly primary: GraphRefLabel | null;
	readonly overflow: ReadonlyArray<GraphRefLabel>;
} {
	const [primary, ...overflow] = labels;
	return {
		primary: primary ?? null,
		overflow,
	};
}

export function formatAuthorInitials(name: string): string {
	const parts = name
		.split(/[\s._-]+/u)
		.filter((part) => part.length > 0)
		.slice(0, 2)
		.map((part) => Array.from(part)[0] ?? "");
	const initials = parts.join("").toUpperCase();
	return initials.length > 0 ? initials : "?";
}

function padTwoDigits(value: number): string {
	return String(value).padStart(2, "0");
}

export function formatCommitTimestamp(timestampSeconds: number): string {
	if (!Number.isFinite(timestampSeconds)) {
		return "";
	}
	const date = new Date(timestampSeconds * 1000);
	const day = padTwoDigits(date.getDate());
	const month = padTwoDigits(date.getMonth() + 1);
	const year = padTwoDigits(date.getFullYear() % 100);
	const hours = padTwoDigits(date.getHours());
	const minutes = padTwoDigits(date.getMinutes());
	return `${day}/${month}/${year} ${hours}:${minutes}`;
}

export function formatCommitTimestampFull(timestampSeconds: number): string {
	if (!Number.isFinite(timestampSeconds)) {
		return "";
	}
	const date = new Date(timestampSeconds * 1000);
	if (Number.isNaN(date.getTime())) {
		return "";
	}
	const year = date.getFullYear();
	const month = padTwoDigits(date.getMonth() + 1);
	const day = padTwoDigits(date.getDate());
	const hours = padTwoDigits(date.getHours());
	const minutes = padTwoDigits(date.getMinutes());
	const seconds = padTwoDigits(date.getSeconds());
	return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}
