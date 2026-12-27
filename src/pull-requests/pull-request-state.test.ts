import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Queue, Schema, Stream } from "effect";
import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlPlay } from "effect/ui/html/testing";
import { Locator, Story, TestHost } from "effect/ui/testing";
import type { CommandError, PullRequestLookupResult } from "../ipc/bindings";
import {
	EMPTY_SYNC_STATE,
	SyncEvent,
	SyncIpc,
	SyncStateKey,
	SyncStateProvider,
	type SyncStateValue,
} from "../sync";
import { RefreshPullRequests } from "./pull-request-commands";
import { PullRequestsIpc } from "./pull-requests-ipc";
import {
	PullRequestStateKey,
	PullRequestStateMessage,
	PullRequestStateProvider,
	readAuthorAvatarUrl,
	readOpenOrDraftPullRequestForRemoteBranch,
	readPullRequestForBranch,
	readRepositoryPullRequestState,
	resolveBadgeForBranchLabel,
} from "./pull-request-state";

const readyResult = (number: number, tip: string): PullRequestLookupResult => ({
	status: "ready",
	avatarsByEmail: {},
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
							pushTarget: null,
							pushTargetRevision: 0,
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
								pushTarget: null,
								pushTargetRevision: 0,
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
								pushTarget: null,
								pushTargetRevision: 0,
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
								pushTarget: null,
								pushTargetRevision: 0,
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

				// Prototype property names on byBranch/badgesByRef return null safely.
				expect(
					readPullRequestForBranch(story.model, "repo-1", "constructor"),
				).toBeNull();
				expect(
					readPullRequestForBranch(story.model, "repo-1", "toString"),
				).toBeNull();

				// Closing tab (repo removed from SyncStateKey.byRepository) prunes state
				// and drops late in-flight responses for that repository.
				story
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "manualFetch",
								pullTarget: null,
								statusRevision: 7,
								triggerRevision: 7,
								pullTargetRevision: 0,
								pushTarget: null,
								pushTargetRevision: 0,
							},
						},
					})
					.expectExact(RefreshPullRequests)
					.keepPending(RefreshPullRequests)
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.resolve(
						RefreshPullRequests,
						readyResult(45, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
					)
					.expectNone();
				expect(
					readRepositoryPullRequestState(story.model, "repo-1").result,
				).toBeNull();
				expect("repo-1" in story.model.byRepository).toBe(false);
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
								pushTarget: null,
								statusRevision: 0,
								triggerRevision: 1,
								pullTargetRevision: 0,
								pushTargetRevision: 0,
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

		// A local branch grouped with a differently-named remote branch must NOT
		// inherit the upstream branch's badge or merged cleanup.
		const lookupWithRemote: PullRequestLookupResult = {
			status: "ready",
			avatarsByEmail: {},
			remoteName: "origin",
			owner: "g-bastianelli",
			repo: "canopy",
			byBranch: {
				release: {
					number: 77,
					state: "merged",
					headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					updatedAt: "2026-12-10T10:00:00Z",
					url: "https://github.com/g-bastianelli/canopy/pull/77",
				},
			},
			badgesByRef: {
				"refs/remotes/origin/release": {
					number: 77,
					state: "merged",
					headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					updatedAt: "2026-12-10T10:00:00Z",
					url: "https://github.com/g-bastianelli/canopy/pull/77",
					evaluatedTip: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					canOfferCleanup: false,
				},
			},
		};
		expect(
			resolveBadgeForBranchLabel(
				lookupWithRemote,
				{
					kind: "localBranch",
					name: "topic",
					isLossyName: false,
					localBranchRefName: "refs/heads/topic",
					remoteRefNames: ["refs/remotes/origin/release"],
				},
				"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			),
		).toBeNull();
		expect(
			resolveBadgeForBranchLabel(
				lookupWithRemote,
				{
					kind: "remoteBranch",
					name: "origin/release",
					isLossyName: false,
					localBranchRefName: null,
					remoteRefNames: ["refs/remotes/origin/release"],
				},
				"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			)?.number,
		).toBe(77);
	});

	it.effect(
		"evicts cached PR results when SyncStateProvider processes a real RepositoryClosed event",
		() =>
			Effect.gen(function* () {
				const Reader = Html.component({
					name: "PrCloseReader",
					model: Schema.Struct({}),
					message: Schema.Never,
					reads: { pullRequests: PullRequestStateKey },
				}).make({
					init: () => ({}),
					update: ($) => $.model,
					view: (h) => {
						const entry = readRepositoryPullRequestState(
							h.reads.pullRequests,
							"repo-1",
						);
						return h.div
							.attr(
								"data-pr-status",
								entry.result === null ? "empty" : entry.result.status,
							)
							.children(
								entry.result?.status === "ready"
									? `#${readPullRequestForBranch(h.reads.pullRequests, "repo-1", "feat/pr")?.number ?? 0}`
									: "none",
							);
					},
				});

				const Host = Html.component({
					name: "PrCloseHost",
					model: Schema.Struct({}),
					message: Schema.Never,
				}).make({
					init: () => ({}),
					update: ($) => $.model,
					view: (h) =>
						SyncStateProvider(h, {
							view: () =>
								PullRequestStateProvider(h, {
									view: () => Reader(h, {}),
								}),
						}),
				});

				const emitters: Array<(event: SyncEvent) => void> = [];
				const syncStream = Stream.callback<SyncEvent>((queue) =>
					Effect.sync(() => {
						emitters.push((event) => {
							Queue.offerUnsafe(queue, event);
						});
					}),
				);
				const syncLayer = Layer.succeed(SyncIpc, {
					fetchAll: () => Effect.succeed({ command: "git fetch" }),
					pullCurrentBranch: () =>
						Effect.succeed({
							branch: "main",
							upstream: "origin/main",
							command: "git pull",
							strategy: "default",
							stoppedWithConflicts: false,
							operation: "none",
						}),
					getPullTarget: () =>
						Effect.succeed({
							kind: "available",
							branch: "main",
							upstream: "origin/main",
						}),
					pushCurrentBranch: () =>
						Effect.succeed({
							branch: "main",
							remote: "origin",
							upstream: "origin/main",
							command: "git push -- origin refs/heads/main:refs/heads/main",
							setUpstream: false,
							forcedWithLease: false,
						}),
					getPushTarget: () =>
						Effect.succeed({
							kind: "upstream",
							branch: "main",
							branchIdentity: "6d61696e",
							remote: "origin",
							upstream: "origin/main",
							upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						}),
					syncEvents: syncStream,
				});
				const lookupLayer = RefreshPullRequests.layer.pipe(
					Layer.provideMerge(
						Layer.succeed(PullRequestsIpc, {
							getPullRequests: () =>
								Effect.succeed(
									readyResult(88, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
								),
							openPullRequestUrl: () => Effect.void,
						}),
					),
				);

				const play = yield* HtmlPlay.make(
					Host.pipe(Component.provide(Layer.mergeAll(syncLayer, lookupLayer))),
					{},
				);

				expect(emitters).toHaveLength(1);
				for (const emit of emitters) {
					emit(
						SyncEvent.SyncTriggered({
							repositoryId: "repo-1",
							trigger: "tabOpen",
							revision: 1,
						}),
					);
				}
				yield* Effect.yieldNow;
				yield* Effect.yieldNow;

				yield* play
					.expect(Locator.attr("data-pr-status", "ready"))
					.toHaveText("#88");

				for (const emit of emitters) {
					emit(SyncEvent.RepositoryClosed({ repositoryId: "repo-1" }));
				}
				yield* Effect.yieldNow;
				yield* Effect.yieldNow;

				yield* play
					.expect(Locator.attr("data-pr-status", "empty"))
					.toHaveText("none");
			}).pipe(Effect.provide(TestHost.layer())),
	);
});

describe("readOpenOrDraftPullRequestForRemoteBranch", () => {
	it("returns open and draft PRs for the matching remote only (AC-104)", () => {
		const baseReady: PullRequestLookupResult = {
			status: "ready",
			avatarsByEmail: {},
			remoteName: "origin",
			owner: "g-bastianelli",
			repo: "canopy",
			byBranch: {
				"feat/open": {
					number: 10,
					state: "open",
					headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					updatedAt: "2026-12-10T10:00:00Z",
					url: "https://github.com/g-bastianelli/canopy/pull/10",
				},
				"feat/draft": {
					number: 11,
					state: "draft",
					headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					updatedAt: "2026-12-10T10:00:00Z",
					url: "https://github.com/g-bastianelli/canopy/pull/11",
				},
				"feat/merged": {
					number: 12,
					state: "merged",
					headRefOid: "cccccccccccccccccccccccccccccccccccccccc",
					updatedAt: "2026-12-10T10:00:00Z",
					url: "https://github.com/g-bastianelli/canopy/pull/12",
				},
				"feat/closed": {
					number: 13,
					state: "closed",
					headRefOid: "dddddddddddddddddddddddddddddddddddddddd",
					updatedAt: "2026-12-10T10:00:00Z",
					url: "https://github.com/g-bastianelli/canopy/pull/13",
				},
			},
			badgesByRef: {},
		};
		const state = {
			byRepository: {
				"repo-1": {
					result: baseReady,
					requestedRevision: 1,
					appliedRevision: 1,
				},
				"repo-unavail": {
					result: {
						status: "unavailable" as const,
						reason: "ghMissing" as const,
						message: "missing",
						fixCommand: "gh auth login",
						details: null,
					},
					requestedRevision: 1,
					appliedRevision: 1,
				},
			},
		};

		expect(
			readOpenOrDraftPullRequestForRemoteBranch(
				state,
				"repo-1",
				"origin",
				"feat/open",
			)?.number,
		).toBe(10);
		expect(
			readOpenOrDraftPullRequestForRemoteBranch(
				state,
				"repo-1",
				"origin",
				"feat/draft",
			)?.number,
		).toBe(11);
		expect(
			readOpenOrDraftPullRequestForRemoteBranch(
				state,
				"repo-1",
				"origin",
				"feat/merged",
			),
		).toBeNull();
		expect(
			readOpenOrDraftPullRequestForRemoteBranch(
				state,
				"repo-1",
				"origin",
				"feat/closed",
			),
		).toBeNull();
		expect(
			readOpenOrDraftPullRequestForRemoteBranch(
				state,
				"repo-1",
				"upstream",
				"feat/open",
			),
		).toBeNull();
		expect(
			readOpenOrDraftPullRequestForRemoteBranch(
				state,
				"repo-1",
				"origin",
				"constructor",
			),
		).toBeNull();
		expect(
			readOpenOrDraftPullRequestForRemoteBranch(
				state,
				"repo-unavail",
				"origin",
				"feat/open",
			),
		).toBeNull();
		expect(
			readOpenOrDraftPullRequestForRemoteBranch(
				state,
				"repo-missing",
				"origin",
				"feat/open",
			),
		).toBeNull();
	});
});

describe("readAuthorAvatarUrl", () => {
	it("returns the resolved avatar only for a ready lookup that knows the email", () => {
		const avatar = "https://avatars.githubusercontent.com/u/1?s=64&v=4";
		const ready: PullRequestLookupResult = {
			status: "ready",
			remoteName: "origin",
			owner: "g-bastianelli",
			repo: "canopy",
			byBranch: {},
			badgesByRef: {},
			avatarsByEmail: { "ada@example.com": avatar },
		};
		expect(readAuthorAvatarUrl(ready, "ada@example.com")).toBe(avatar);
		expect(readAuthorAvatarUrl(ready, "grace@example.com")).toBeNull();
		expect(readAuthorAvatarUrl(ready, "toString")).toBeNull();
		expect(readAuthorAvatarUrl(null, "ada@example.com")).toBeNull();
		expect(
			readAuthorAvatarUrl({ status: "noGitHubRemote" }, "ada@example.com"),
		).toBeNull();
	});
});
