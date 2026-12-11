import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Story } from "effect/ui/testing";
import type { CommandError, PullRequestLookupResult } from "../ipc/bindings";
import { EMPTY_SYNC_STATE, SyncStateKey, type SyncStateValue } from "../sync";
import { RefreshPullRequests } from "./pull-request-commands";
import {
	PullRequestStateMessage,
	PullRequestStateProvider,
	readPullRequestForBranch,
	readRepositoryPullRequestState,
	resolveBadgeForBranchLabel,
} from "./pull-request-state";

const readyResult = (number: number, tip: string): PullRequestLookupResult => ({
	status: "ready",
	remoteName: "origin",
	owner: "g-bastianelli",
	repo: "canopy",
	byBranch: {
		"feat/pr": {
			number,
			state: "merged",
			headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			updatedAt: "2026-12-10T10:00:00Z",
			url: `https://github.com/g-bastianelli/canopy/pull/${number}`,
		},
		"feat/open": {
			number: number + 1,
			state: "open",
			headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			updatedAt: "2026-12-10T11:00:00Z",
			url: `https://github.com/g-bastianelli/canopy/pull/${number + 1}`,
		},
	},
	badgesByRef: {
		"refs/heads/feat/pr": {
			number,
			state: "merged",
			headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			updatedAt: "2026-12-10T10:00:00Z",
			url: `https://github.com/g-bastianelli/canopy/pull/${number}`,
			evaluatedTip: tip,
			canOfferCleanup: true,
		},
		"refs/heads/feat/open": {
			number: number + 1,
			state: "open",
			headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			updatedAt: "2026-12-10T11:00:00Z",
			url: `https://github.com/g-bastianelli/canopy/pull/${number + 1}`,
			evaluatedTip: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			canOfferCleanup: false,
		},
	},
});

describe("PullRequestStateProvider Story", () => {
	it.effect(
		"triggers PR lookup on TabOpen, ManualFetch, and AutoFetch only, ignoring status-only sync updates and stale responses (D1, AC-039)",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(PullRequestStateProvider, {});
				const tabOpenSync: SyncStateValue = {
					byRepository: {
						"repo-1": {
							autoFetch: { state: "idle" },
							lastTrigger: "tabOpen",
							pullTarget: null,
							statusRevision: 0,
							triggerRevision: 1,
							pullTargetRevision: 0,
						},
					},
				};

				story
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(SyncStateKey, tabOpenSync)
					.expectExact(RefreshPullRequests)
					.resolve(
						RefreshPullRequests,
						readyResult(42, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
					)
					.expectNone();

				expect(
					readPullRequestForBranch(story.model, "repo-1", "feat/pr")?.number,
				).toBe(42);
				expect(
					readRepositoryPullRequestState(story.model, "repo-1").appliedRevision,
				).toBe(1);

				// AutoFetchStatus transition without triggerRevision change must NOT trigger lookup (D1).
				story
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "running" },
								lastTrigger: "tabOpen",
								pullTarget: null,
								statusRevision: 2,
								triggerRevision: 1,
								pullTargetRevision: 0,
							},
						},
					})
					.expectNone();

				// ManualFetch increments triggerRevision -> triggers lookup.
				story
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "manualFetch",
								pullTarget: null,
								statusRevision: 3,
								triggerRevision: 4,
								pullTargetRevision: 0,
							},
						},
					})
					.expectExact(RefreshPullRequests)
					.resolve(
						RefreshPullRequests,
						readyResult(43, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
					)
					.expectNone();

				// Stale out-of-order response from revision 2 must not overwrite revision 4.
				story
					.send(
						PullRequestStateMessage.SucceededLookup({
							repositoryId: "repo-1",
							triggerRevision: 2,
							result: readyResult(
								10,
								"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							),
						}),
					)
					.expectNone();
				expect(
					readPullRequestForBranch(story.model, "repo-1", "feat/pr")?.number,
				).toBe(43);

				// AutoFetch increments triggerRevision -> refreshes PR status.
				story
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "autoFetch",
								pullTarget: null,
								statusRevision: 5,
								triggerRevision: 6,
								pullTargetRevision: 0,
							},
						},
					})
					.expectExact(RefreshPullRequests)
					.resolve(
						RefreshPullRequests,
						readyResult(44, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
					)
					.expectNone();
				expect(
					readPullRequestForBranch(story.model, "repo-1", "feat/pr")?.number,
				).toBe(44);

				// Closing tab prunes state.
				story.shared(SyncStateKey, EMPTY_SYNC_STATE).expectNone();
				expect(
					readRepositoryPullRequestState(story.model, "repo-1").result,
				).toBeNull();
			}),
	);

	it.effect(
		"converts unexpected IPC failure into ghFailed unavailable state and ignores closed-tab errors",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(PullRequestStateProvider, {});
				const unexpectedErr: CommandError = {
					message: "gh executable crashed",
					output: "gh executable crashed",
					command: "gh api graphql",
					exitCode: 1,
					failureClass: { kind: "Other" },
				};

				story
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "tabOpen",
								pullTarget: null,
								statusRevision: 0,
								triggerRevision: 1,
								pullTargetRevision: 0,
							},
						},
					})
					.expectExact(RefreshPullRequests)
					.fail(RefreshPullRequests, unexpectedErr)
					.expectNone();

				const state = readRepositoryPullRequestState(story.model, "repo-1");
				expect(state.result).toEqual({
					status: "unavailable",
					reason: "ghFailed",
					message: "GitHub pull request lookup failed.",
					fixCommand: "gh auth status",
					details: "gh executable crashed",
				});
			}),
	);

	it("hides stale merged/closed badges when local tip moves ahead between lookups (AC-076)", () => {
		const lookup = readyResult(42, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
		const mergedAtEvaluatedTip = resolveBadgeForBranchLabel(
			lookup,
			{
				kind: "localBranch",
				name: "feat/pr",
				isLossyName: false,
				localBranchRefName: "refs/heads/feat/pr",
				remoteRefNames: [],
			},
			"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		);
		expect(mergedAtEvaluatedTip?.number).toBe(42);
		expect(mergedAtEvaluatedTip?.canOfferCleanup).toBe(true);

		const mergedAfterNewCommit = resolveBadgeForBranchLabel(
			lookup,
			{
				kind: "localBranch",
				name: "feat/pr",
				isLossyName: false,
				localBranchRefName: "refs/heads/feat/pr",
				remoteRefNames: [],
			},
			"cccccccccccccccccccccccccccccccccccccccc",
		);
		expect(mergedAfterNewCommit).toBeNull();

		const openAfterNewCommit = resolveBadgeForBranchLabel(
			lookup,
			{
				kind: "localBranch",
				name: "feat/open",
				isLossyName: false,
				localBranchRefName: "refs/heads/feat/open",
				remoteRefNames: [],
			},
			"dddddddddddddddddddddddddddddddddddddddd",
		);
		expect(openAfterNewCommit?.number).toBe(43);
		expect(openAfterNewCommit?.canOfferCleanup).toBe(false);
	});
});
