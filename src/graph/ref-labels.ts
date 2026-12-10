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
			readonly localBranch: LocalBranchRef;
			readonly remoteBranches: ReadonlyArray<RemoteBranchRef>;
			readonly hasRemote: boolean;
	  }
	| {
			readonly kind: "remoteBranch";
			readonly key: string;
			readonly name: string;
			readonly remoteBranch: RemoteBranchRef;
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

function matchesLocalBranch(
	localName: string,
	localBranch: LocalBranchRef | null,
	remote: RemoteBranchRef,
): boolean {
	if (remote.branch === localName) {
		return true;
	}
	return (
		localBranch?.upstream !== null &&
		localBranch?.upstream !== undefined &&
		localBranch.upstream.refName === remote.refName
	);
}

function consumeMatchingRemotes(
	localName: string,
	localBranch: LocalBranchRef | null,
	remainingRemotes: Array<RemoteBranchRef>,
): {
	readonly matched: ReadonlyArray<RemoteBranchRef>;
	readonly rest: Array<RemoteBranchRef>;
} {
	const matched: Array<RemoteBranchRef> = [];
	const rest: Array<RemoteBranchRef> = [];
	for (const remote of remainingRemotes) {
		if (matchesLocalBranch(localName, localBranch, remote)) {
			matched.push(remote);
		} else {
			rest.push(remote);
		}
	}
	return { matched, rest };
}

function buildLabelsForCommit(
	commit: string,
	refs: RepositoryRefs,
	bucket: CommitRefBucket,
): ReadonlyArray<GraphRefLabel> {
	const labels: Array<GraphRefLabel> = [];
	let remainingRemotes = bucket.remotes.slice();
	let consumedHeadLocalName: string | null = null;

	if (refs.head.kind === "branch" && refs.head.commit === commit) {
		const headName = refs.head.name;
		const headLocal =
			bucket.locals.find((branch) => branch.name === headName) ?? null;
		const { matched, rest } = consumeMatchingRemotes(
			headName,
			headLocal,
			remainingRemotes,
		);
		remainingRemotes = rest;
		consumedHeadLocalName = headName;
		labels.push({
			kind: "headBranch",
			key: `head:${refs.head.refName}`,
			name: headName,
			localBranch: headLocal,
			remoteBranches: matched,
			hasRemote: matched.length > 0,
		});
	} else if (refs.head.kind === "detached" && refs.head.commit === commit) {
		labels.push({
			kind: "detachedHead",
			key: `head:detached:${commit}`,
			name: "HEAD",
			commit,
		});
	}

	for (const local of bucket.locals) {
		if (local.name === consumedHeadLocalName) {
			continue;
		}
		const { matched, rest } = consumeMatchingRemotes(
			local.name,
			local,
			remainingRemotes,
		);
		remainingRemotes = rest;
		labels.push({
			kind: "localBranch",
			key: `local:${local.refName}`,
			name: local.name,
			localBranch: local,
			remoteBranches: matched,
			hasRemote: matched.length > 0,
		});
	}

	for (const remote of remainingRemotes) {
		labels.push({
			kind: "remoteBranch",
			key: `remote:${remote.refName}`,
			name: remote.name,
			remoteBranch: remote,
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
		const labels = buildLabelsForCommit(commit, refs, bucket);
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
		.map((part) => Array.from(part)[0] ?? "");
	const initials = parts.join("").slice(0, 2).toUpperCase();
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
