import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type {
	BranchPullRequestBadge,
	CommandError,
	PullRequestLookupResult,
	PullRequestSummary,
	RepositoryId,
} from "../ipc/bindings";
import { SyncStateKey, type SyncStateValue } from "../sync";
import { RefreshPullRequests } from "./pull-request-commands";
import {
	CommandErrorSchema,
	PullRequestLookupResultSchema,
} from "./pull-requests-ipc-schemas";

const RepositoryPullRequestEntrySchema = Schema.Struct({
	result: Schema.NullOr(PullRequestLookupResultSchema),
	requestedRevision: Schema.Finite,
	appliedRevision: Schema.Finite,
});
export type RepositoryPullRequestEntry =
	typeof RepositoryPullRequestEntrySchema.Type;

export const PullRequestStateValue = Schema.Struct({
	byRepository: Schema.Record(Schema.String, RepositoryPullRequestEntrySchema),
});
export type PullRequestStateValue = typeof PullRequestStateValue.Type;

export const EMPTY_PULL_REQUEST_STATE: PullRequestStateValue = {
	byRepository: {},
};

const DEFAULT_REPOSITORY_PR_STATE: RepositoryPullRequestEntry = {
	result: null,
	requestedRevision: 0,
	appliedRevision: 0,
};

/**
 * Shared key exposing per-repository GitHub pull request lookup results and
 * monotonic revisions across tabs and graph views.
 */
export const PullRequestStateKey = Component.sharedKey({
	name: "PullRequestState",
	schema: PullRequestStateValue,
});

export function readRepositoryPullRequestState(
	state: PullRequestStateValue,
	repositoryId: RepositoryId,
): RepositoryPullRequestEntry {
	return Object.hasOwn(state.byRepository, repositoryId)
		? (state.byRepository[repositoryId] ?? DEFAULT_REPOSITORY_PR_STATE)
		: DEFAULT_REPOSITORY_PR_STATE;
}

/**
 * Ordered output for downstream `I-021`: returns the last D1-selected pull
 * request for `branchName` in `repositoryId`, or `null` when unavailable.
 */
export function readPullRequestForBranch(
	state: PullRequestStateValue,
	repositoryId: RepositoryId,
	branchName: string,
): PullRequestSummary | null {
	const result = readRepositoryPullRequestState(state, repositoryId).result;
	if (
		result === null ||
		result.status !== "ready" ||
		!Object.hasOwn(result.byBranch, branchName)
	) {
		return null;
	}
	return result.byBranch[branchName] ?? null;
}

/**
 * Returns the last D1-selected pull request for `remote`/`branch` when the
 * lookup succeeded for `remote` and the PR is currently `open` or `draft`
 * (AC-104). Returns `null` for merged/closed PRs, other remotes, or
 * unavailable lookups.
 */
export function readOpenOrDraftPullRequestForRemoteBranch(
	state: PullRequestStateValue,
	repositoryId: RepositoryId,
	remote: string,
	branch: string,
): PullRequestSummary | null {
	const result = readRepositoryPullRequestState(state, repositoryId).result;
	if (
		result === null ||
		result.status !== "ready" ||
		result.remoteName !== remote ||
		!Object.hasOwn(result.byBranch, branch)
	) {
		return null;
	}
	const pr = result.byBranch[branch];
	if (pr === undefined || (pr.state !== "open" && pr.state !== "draft")) {
		return null;
	}
	return pr;
}

/** Avatar URL for `authorEmail` in the current lookup result; none until it is ready. */
export function readAuthorAvatarUrl(
	result: PullRequestLookupResult | null,
	authorEmail: string,
): string | null {
	if (
		result === null ||
		result.status !== "ready" ||
		!Object.hasOwn(result.avatarsByEmail, authorEmail)
	) {
		return null;
	}
	return result.avatarsByEmail[authorEmail] ?? null;
}

export interface BranchLabelRefInput {
	readonly kind: "headBranch" | "localBranch" | "remoteBranch";
	readonly name: string;
	readonly isLossyName: boolean;
	readonly localBranchRefName: string | null;
	readonly remoteRefNames: ReadonlyArray<string>;
}

/**
 * Resolves the visible pull request badge for a graph branch label, hiding
 * stale merged/closed badges and cleanup offers if the local branch tip moved
 * since the last lookup (AC-047, AC-049, AC-050, AC-076).
 */
export function resolveBadgeForBranchLabel(
	result: PullRequestLookupResult | null,
	label: BranchLabelRefInput,
	commitHash: string,
): BranchPullRequestBadge | null {
	if (result === null || result.status !== "ready" || label.isLossyName) {
		return null;
	}
	const candidateRefs: ReadonlyArray<string> =
		label.kind === "headBranch" || label.kind === "localBranch"
			? [label.localBranchRefName ?? `refs/heads/${label.name}`]
			: label.remoteRefNames;

	let badge: BranchPullRequestBadge | null = null;
	for (const refName of candidateRefs) {
		if (!Object.hasOwn(result.badgesByRef, refName)) {
			continue;
		}
		const found = result.badgesByRef[refName];
		if (found !== undefined) {
			badge = found;
			break;
		}
	}
	if (badge === null) {
		return null;
	}
	if (
		(badge.state === "merged" || badge.state === "closed") &&
		commitHash !== badge.evaluatedTip &&
		commitHash !== badge.headRefOid
	) {
		return null;
	}
	return badge;
}

export const PullRequestStateMessage = UiSchema.TaggedEnum({
	ChangedSyncState: {},
	SucceededLookup: {
		repositoryId: Schema.String,
		triggerRevision: Schema.Finite,
		result: PullRequestLookupResultSchema,
	},
	FailedLookup: {
		repositoryId: Schema.String,
		triggerRevision: Schema.Finite,
		error: CommandErrorSchema,
	},
});
export type PullRequestStateMessage = typeof PullRequestStateMessage.Type;

function makeRefreshCommand(repositoryId: string, triggerRevision: number) {
	return RefreshPullRequests.make({ repositoryId, triggerRevision }).pipe(
		Command.match({
			onSuccess: (result) =>
				PullRequestStateMessage.SucceededLookup({
					repositoryId,
					triggerRevision,
					result,
				}),
			onFailure: (error) =>
				PullRequestStateMessage.FailedLookup({
					repositoryId,
					triggerRevision,
					error,
				}),
		}),
	);
}

function planSyncReconcile(
	current: Readonly<Record<string, RepositoryPullRequestEntry>>,
	sync: SyncStateValue,
) {
	const next: Record<string, RepositoryPullRequestEntry> = {};
	const commands: Array<ReturnType<typeof makeRefreshCommand>> = [];

	for (const [repositoryId, syncEntry] of Object.entries(sync.byRepository)) {
		const existing = Object.hasOwn(current, repositoryId)
			? (current[repositoryId] ?? DEFAULT_REPOSITORY_PR_STATE)
			: DEFAULT_REPOSITORY_PR_STATE;
		if (syncEntry.triggerRevision > existing.requestedRevision) {
			next[repositoryId] = {
				...existing,
				requestedRevision: syncEntry.triggerRevision,
			};
			commands.push(
				makeRefreshCommand(repositoryId, syncEntry.triggerRevision),
			);
		} else {
			next[repositoryId] = existing;
		}
	}

	return { byRepository: next, commands };
}

function applyLookupOutcome(
	model: PullRequestStateValue,
	sync: SyncStateValue,
	repositoryId: string,
	triggerRevision: number,
	result: PullRequestLookupResult,
): PullRequestStateValue {
	if (!Object.hasOwn(sync.byRepository, repositoryId)) {
		return model;
	}
	const existing = Object.hasOwn(model.byRepository, repositoryId)
		? (model.byRepository[repositoryId] ?? DEFAULT_REPOSITORY_PR_STATE)
		: DEFAULT_REPOSITORY_PR_STATE;
	if (triggerRevision < existing.appliedRevision) {
		return model;
	}
	return {
		byRepository: {
			...model.byRepository,
			[repositoryId]: {
				result,
				requestedRevision: Math.max(
					existing.requestedRevision,
					triggerRevision,
				),
				appliedRevision: triggerRevision,
			},
		},
	};
}

function toUnexpectedLookupFailure(
	error: CommandError,
): PullRequestLookupResult {
	return {
		status: "unavailable",
		reason: "ghFailed",
		message: "GitHub pull request lookup failed.",
		fixCommand: "gh auth status",
		details: error.message.trim().length > 0 ? error.message : null,
	};
}

export const PullRequestStateProvider = Html.component({
	name: "PullRequestState",
	model: PullRequestStateValue,
	message: PullRequestStateMessage,
	reads: {
		sync: {
			owner: SyncStateKey,
			onChange: () => PullRequestStateMessage.ChangedSyncState(),
		},
	},
	shares: {
		key: PullRequestStateKey,
		value: ({ model }) => model,
		schema: PullRequestStateValue,
	},
	restore: false,
}).make({
	init: () => EMPTY_PULL_REQUEST_STATE,
	update: {
		ChangedSyncState: ($) => {
			const planned = planSyncReconcile($.model.byRepository, $.reads.sync);
			const next = $.evolve({ byRepository: planned.byRepository });
			return planned.commands.length > 0 ? next.run(...planned.commands) : next;
		},
		SucceededLookup: ($, { repositoryId, triggerRevision, result }) =>
			applyLookupOutcome(
				$.model,
				$.reads.sync,
				repositoryId,
				triggerRevision,
				result,
			),
		FailedLookup: ($, { repositoryId, triggerRevision, error }) => {
			if (error.message.includes("is not open")) {
				return $.model;
			}
			return applyLookupOutcome(
				$.model,
				$.reads.sync,
				repositoryId,
				triggerRevision,
				toUnexpectedLookupFailure(error),
			);
		},
	},
});
