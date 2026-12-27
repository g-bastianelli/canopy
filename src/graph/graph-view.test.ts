import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import {
	CheckoutBlockedDialog,
	CheckoutBlockedDialogEvents,
	CreateBranchDialog,
	CreateBranchDialogEvents,
	DeleteBranchDialog,
	DeleteBranchDialogEvents,
	DeleteRemoteBranchDialog,
	DeleteRemoteBranchDialogEvents,
} from "../branches";
import { CommitDetailEvents, CommitDetailPanel } from "../commit-detail";
import { ConflictView, ConflictViewEvents } from "../conflicts";
import {
	AbortOperation,
	AbortOperationDialog,
	AbortOperationDialogEvents,
	AbortStashApplyDialog,
	AbortStashApplyDialogEvents,
	ContinueOperation,
	SkipOperation,
	SkipOperationDialog,
	SkipOperationDialogEvents,
} from "../history";
import type {
	CommandError,
	GraphCommit,
	GraphSnapshot,
	HistoryPage,
	StashEntry,
	WorkingCopyEntry,
	WorkingCopyStatus,
	WorktreeInfo,
} from "../ipc/bindings";
import { OperationStateKey } from "../components";
import {
	EMPTY_PULL_REQUEST_STATE,
	OpenPullRequestUrl,
	PullRequestStateKey,
} from "../pull-requests";
import {
	DropStashDialog,
	DropStashDialogEvents,
	EMPTY_WORKING_COPY_STATUS,
	StashDetailPanel,
	StashDetailPanelEvents,
	WORKING_COPY_ROW_ID,
	workingCopyEntryKey,
	WorkingCopyPanel,
	WorkingCopyPanelEvents,
} from "../working-copy";
import { graphSubscriptions } from "./graph-branch-actions";
import {
	applyNextPageLoaded,
	buildInitialGraphData,
	stashNodeId,
} from "./graph-data";
import {
	AbortStashApply,
	ApplyStash,
	CreateStash,
	DropStash,
	PopStash,
} from "./graph-stash-commands";
import {
	CheckoutBranch,
	CreateBranch,
	DeleteLocalBranch,
	DeleteRemoteBranch,
	DeleteWorktreeAndBranch,
	GraphViewEvents,
	GraphViewNoDeps,
	LoadGraphSnapshot,
	LoadNextHistoryPage,
	ReloadGraphPages,
	StashAndSwitch,
} from "./graph-view";
import { createInitialGraphModel } from "./graph-initial-model";
import { GraphViewMessage } from "./graph-view-model";
import { ObserveViewportHeight } from "./graph-viewport-mount";

function makeCommit(
	index: number,
	parents: ReadonlyArray<string>,
	overrides: Partial<GraphCommit> = {},
): GraphCommit {
	return {
		hash: `commit-${String(index).padStart(4, "0")}`,
		parents: [...parents],
		authorName: "Ada Lovelace",
		authorEmail: "ada@example.com",
		authorTimestamp: 1_733_600_000 - index * 60,
		subject: `Commit message ${index}`,
		...overrides,
	};
}

function commitAt(
	commits: ReadonlyArray<GraphCommit>,
	index: number,
): GraphCommit {
	const commit = commits[index];
	if (commit === undefined) {
		throw new Error(`Missing test fixture commit at index ${index}`);
	}
	return commit;
}

function commitHashAt(
	commits: ReadonlyArray<GraphCommit>,
	index: number,
): string {
	return commitAt(commits, index).hash;
}

function makeTestWorkingCopyEntry(
	path: string,
	side: WorkingCopyEntry["side"],
	changeType: WorkingCopyEntry["changeType"],
): WorkingCopyEntry {
	return {
		path,
		oldPath: null,
		pathBytes: Array.from(new TextEncoder().encode(path)),
		oldPathBytes: null,
		changeType,
		side,
		conflicted: changeType === "conflicted",
	};
}

function makeChainCommits(count: number, startIndex = 0): Array<GraphCommit> {
	const commits: Array<GraphCommit> = [];
	for (let i = 0; i < count; i += 1) {
		const idx = startIndex + i;
		const parentHash =
			idx + 1 < startIndex + count
				? `commit-${String(idx + 1).padStart(4, "0")}`
				: null;
		commits.push(makeCommit(idx, parentHash === null ? [] : [parentHash]));
	}
	return commits;
}

function makeSnapshot(
	commits: ReadonlyArray<GraphCommit>,
	options: {
		readonly hasMore?: boolean;
		readonly nextOffset?: number | null;
		readonly worktrees?: ReadonlyArray<WorktreeInfo>;
		readonly stashes?: ReadonlyArray<StashEntry>;
	} = {},
): GraphSnapshot {
	const headHash = commits[0]?.hash ?? "";
	return {
		refs: {
			head:
				commits.length > 0
					? {
							kind: "branch",
							name: "main",
							refName: "refs/heads/main",
							commit: headHash,
							isLossyName: false,
						}
					: {
							kind: "unborn",
							name: "main",
							refName: "refs/heads/main",
						},
			localBranches:
				commits.length > 0
					? [
							{
								name: "main",
								refName: "refs/heads/main",
								target: headHash,
								upstream: {
									refName: "refs/remotes/origin/main",
									shortName: "origin/main",
									remoteName: "origin",
									remoteRef: "refs/heads/main",
								},
								isLossyName: false,
							},
						]
					: [],
			remoteBranches: [],
			tags: [],
		},
		worktrees: [...(options.worktrees ?? [])],
		stashes: [...(options.stashes ?? [])],
		history: {
			commits: [...commits],
			offset: 0,
			pageSize: 5000,
			hasMore: options.hasMore ?? false,
			nextOffset: options.nextOffset ?? null,
		},
	};
}

describe("GraphView Story", () => {
	it.effect(
		"triggers next page only within one screen of the bottom and keeps selection (AC-011)",
		() =>
			Effect.gen(function* () {
				const page1Commits = makeChainCommits(100, 0);
				const page2Commits = makeChainCommits(20, 100);
				// Link page1 tail to page2 head.
				page1Commits[99] = makeCommit(99, [page2Commits[0]!.hash]);

				const page2: HistoryPage = {
					commits: page2Commits,
					offset: 100,
					pageSize: 100,
					hasMore: false,
					nextOffset: null,
				};

				const story = yield* Story.make(GraphViewNoDeps, {
					repositoryId: "repo-1",
					repositoryName: "canopy",
				});

				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(page1Commits, {
								hasMore: true,
								nextOffset: 100,
							}),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.send(GraphViewMessage.ResizedViewport({ height: 600 }))
					.send(GraphViewMessage.ClickedRow({ rowId: "commit-0002" }))
					// 100 rows = 3000px; viewport = 600px -> threshold at scrollTop >= 1800.
					.send(GraphViewMessage.Scrolled({ top: 1799 }))
					.expectNone()
					.send(GraphViewMessage.Scrolled({ top: 1800 }))
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-1",
							offset: 100,
							generation: 1,
						}),
					)
					.resolve(
						LoadNextHistoryPage,
						GraphViewMessage.SucceededLoadNextPage({
							page: page2,
							generation: 1,
						}),
					)
					.expectNone();

				expect(story.model.data?.rows.length).toBe(120);
				expect(story.model.selectedRowId).toBe("commit-0002");
			}),
	);

	it.effect(
		"reloads only loaded pages on repositoryChanged, keeps scroll and selection, and clears vanished selection (AC-015)",
		() =>
			Effect.gen(function* () {
				const page1Commits = makeChainCommits(100, 0);
				const page2Commits = makeChainCommits(20, 100);
				page1Commits[99] = makeCommit(99, [commitHashAt(page2Commits, 0)]);
				const page2: HistoryPage = {
					commits: page2Commits,
					offset: 100,
					pageSize: 100,
					hasMore: true,
					nextOffset: 120,
				};

				const story = yield* Story.make(GraphViewNoDeps, {
					repositoryId: "repo-1",
					repositoryName: "canopy",
				});
				expect(story.subscriptions).toEqual(["repositoryChanges"]);

				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(page1Commits, {
								hasMore: true,
								nextOffset: 100,
							}),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.send(GraphViewMessage.ResizedViewport({ height: 600 }))
					// Unrelated repository events do nothing.
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-other",
						}),
					)
					.expectNone()
					// Load page 2 (with page 3 still available via hasMore: true).
					.send(GraphViewMessage.Scrolled({ top: 1800 }))
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-1",
							offset: 100,
							generation: 1,
						}),
					)
					.resolve(
						LoadNextHistoryPage,
						GraphViewMessage.SucceededLoadNextPage({
							page: page2,
							generation: 1,
						}),
					)
					.expectNone()
					// Select a commit on page 2 and scroll to a non-page-3 position.
					.send(GraphViewMessage.ClickedRow({ rowId: "commit-0105" }))
					.send(GraphViewMessage.Scrolled({ top: 2000 }))
					.expectNone()
					// Matching repositoryChanged reloads ONLY the 2 loaded pages (never page 3).
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-1",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 2,
							generation: 2,
						}),
					);

				const freshTopCommit = makeCommit(
					9000,
					[commitHashAt(page1Commits, 0)],
					{
						subject: "New external commit",
					},
				);
				const tailFromPage1 = commitAt(page1Commits, 99);
				const reloadedPage1 = [freshTopCommit, ...page1Commits.slice(0, 99)];
				const reloadedPage2: HistoryPage = {
					commits: [tailFromPage1, ...page2Commits],
					offset: 100,
					pageSize: 100,
					hasMore: true,
					nextOffset: 121,
				};

				story
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(reloadedPage1, {
								hasMore: true,
								nextOffset: 100,
							}),
							extraPages: [reloadedPage2],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expectNone();

				expect(story.model.loadedPageCount).toBe(2);
				expect(story.model.scrollTop).toBe(2000);
				expect(story.model.selectedRowId).toBe("commit-0105");
				expect(story.model.data?.commits[0]?.subject).toBe(
					"New external commit",
				);

				// Next change drops commit-0105 (e.g., reset/rebase): selection clears while scroll stays valid.
				story
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-1",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 2,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(page1Commits, {
								hasMore: true,
								nextOffset: 100,
							}),
							extraPages: [
								{
									commits: page2Commits.slice(0, 5),
									offset: 100,
									pageSize: 100,
									hasMore: false,
									nextOffset: null,
								},
							],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expectNone();

				expect(story.model.selectedRowId).toBeNull();
				expect(story.model.scrollTop).toBe(2000);
			}),
	);

	it.effect(
		"coalesces overlapping repositoryChanged events into one trailing reload and invalidates stale next-page loads",
		() =>
			Effect.gen(function* () {
				const page1 = makeChainCommits(100, 0);
				const page2 = makeChainCommits(10, 100);
				page1[99] = makeCommit(99, [commitHashAt(page2, 0)]);

				const story = yield* Story.make(GraphViewNoDeps, {
					repositoryId: "repo-1",
					repositoryName: "canopy",
				});

				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(page1, {
								hasMore: true,
								nextOffset: 100,
							}),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.send(GraphViewMessage.ResizedViewport({ height: 600 }))
					// Start an older-page load, then keep it pending as repositoryChanged arrives.
					.send(GraphViewMessage.Scrolled({ top: 1800 }))
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-1",
							offset: 100,
							generation: 1,
						}),
					)
					.keepPending(LoadNextHistoryPage)
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-1",
						}),
					)
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-1",
							offset: 100,
							generation: 1,
						}),
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 2,
						}),
					)
					.keepPending(ReloadGraphPages)
					// Multiple bursts while reloading coalesce into a single pendingReload.
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-1",
						}),
					)
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-1",
						}),
					)
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-1",
							offset: 100,
							generation: 1,
						}),
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 2,
						}),
					)
					// Stale next-page response from before the reload is ignored.
					.resolve(
						LoadNextHistoryPage,
						GraphViewMessage.SucceededLoadNextPage({
							page: {
								commits: page2,
								offset: 100,
								pageSize: 100,
								hasMore: false,
								nextOffset: null,
							},
							generation: 1,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 2,
						}),
					)
					// Finishing generation 2 triggers exactly ONE trailing reload (generation 3).
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(page1, {
								hasMore: false,
								nextOffset: null,
							}),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(page1, {
								hasMore: false,
								nextOffset: null,
							}),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expectNone();

				expect(story.model.reloading).toBe(false);
				expect(story.model.pendingReload).toBe(false);
				expect(story.model.data?.rows.length).toBe(100);
			}),
	);

	it.effect(
		"defers pagination during reload, keeps selections pushed past page 1, and skips superseded intermediate reload results",
		() =>
			Effect.gen(function* () {
				const page1 = makeChainCommits(100, 0);
				const tailCommit = makeCommit(100, []);
				page1[99] = makeCommit(99, [tailCommit.hash]);

				const story = yield* Story.make(GraphViewNoDeps, {
					repositoryId: "repo-1",
					repositoryName: "canopy",
				});

				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(page1, {
								hasMore: false,
								nextOffset: null,
							}),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.send(GraphViewMessage.ResizedViewport({ height: 600 }))
					.send(GraphViewMessage.ClickedRow({ rowId: "commit-0099" }))
					.send(GraphViewMessage.Scrolled({ top: 2400 }))
					.expectNone()
					// Reload starts; scrolling while reloading must NOT start pagination.
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-1",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 2,
						}),
					)
					.keepPending(ReloadGraphPages)
					.send(GraphViewMessage.Scrolled({ top: 2420 }))
					// A newer change arrives while gen 2 is in flight.
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-1",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 2,
						}),
					)
					// Even if gen 2 returns an empty/shrunk intermediate snapshot, it is
					// skipped so scroll (2420) and selection (commit-0099) stay intact for gen 3.
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot([]),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 3,
						}),
					);

				// Gen 3 adds a new top commit, pushing commit-0099 onto page 2 (hasMore: true).
				const newTop = makeCommit(9000, [commitHashAt(page1, 0)]);
				const page1Tail = commitAt(page1, 99);
				const shiftedPage1 = [newTop, ...page1.slice(0, 99)];
				story
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(shiftedPage1, {
								hasMore: true,
								nextOffset: 100,
							}),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					// Selection row ID and commit hash stay intact across the page boundary.
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-1",
							offset: 100,
							generation: 3,
						}),
					);

				expect(story.model.selectedRowId).toBe("commit-0099");
				expect(story.model.selectedCommitHash).toBe(page1Tail.hash);

				story
					.resolve(
						LoadNextHistoryPage,
						GraphViewMessage.SucceededLoadNextPage({
							page: {
								commits: [page1Tail, tailCommit],
								offset: 100,
								pageSize: 100,
								hasMore: false,
								nextOffset: null,
							},
							generation: 3,
						}),
					)
					.expectNone();

				expect(story.model.scrollTop).toBe(2420);
				expect(story.model.selectedRowId).toBe("commit-0099");
				expect(story.model.selectedCommitHash).toBe(page1Tail.hash);
			}),
	);

	it.effect(
		"applies non-empty updates on sustained trailing reloads without starving UI",
		() =>
			Effect.gen(function* () {
				const initialCommits = makeChainCommits(5, 0);
				const story = yield* Story.make(GraphViewNoDeps, {
					repositoryId: "repo-1",
					repositoryName: "canopy",
				});

				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(initialCommits),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.expectNone()
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-1",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 2,
						}),
					)
					.keepPending(ReloadGraphPages)
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-1",
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(initialCommits),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 3,
						}),
					)
					.keepPending(ReloadGraphPages)
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-1",
						}),
					);

				// On the second consecutive pendingReload, non-empty updates are applied immediately.
				const sustainedTop = makeCommit(
					9100,
					[commitHashAt(initialCommits, 0)],
					{ subject: "Sustained update" },
				);
				story
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot([sustainedTop, ...initialCommits]),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 4,
						}),
					);

				expect(story.model.data?.commits[0]?.subject).toBe("Sustained update");

				story
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot([sustainedTop, ...initialCommits]),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 4,
						}),
					)
					.expectNone();
			}),
	);

	it.effect(
		"blocks deferred pagination while reloadError is active and resumes after refresh succeeds",
		() =>
			Effect.gen(function* () {
				const page1 = makeChainCommits(100, 0);
				const page2Tail = makeCommit(100, []);
				page1[99] = makeCommit(99, [page2Tail.hash]);

				const story = yield* Story.make(GraphViewNoDeps, {
					repositoryId: "repo-1",
					repositoryName: "canopy",
				});

				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(page1, {
								hasMore: true,
								nextOffset: 100,
							}),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.send(GraphViewMessage.ResizedViewport({ height: 600 }))
					.expectNone()
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-1",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 2,
						}),
					)
					.keepPending(ReloadGraphPages)
					// Scroll into next-page threshold while reload is active; pagination is deferred.
					.send(GraphViewMessage.Scrolled({ top: 2400 }))
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.FailedReloadGraph({
							error: {
								message: "Reload failed",
								output: "fatal: transient error",
								command: "git log",
								exitCode: 128,
								failureClass: { kind: "Other" },
							},
							generation: 2,
						}),
					)
					// Retained cursor may be invalidated relative to changed history; block paging until refresh succeeds.
					.expectNone();

				expect(story.model.reloadError?.message).toBe("Reload failed");

				story
					.send(GraphViewMessage.RequestedReload())
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-1",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(page1, {
								hasMore: true,
								nextOffset: 100,
							}),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-1",
							offset: 100,
							generation: 3,
						}),
					)
					.resolve(
						LoadNextHistoryPage,
						GraphViewMessage.SucceededLoadNextPage({
							page: {
								commits: [page2Tail],
								offset: 100,
								pageSize: 100,
								hasMore: false,
								nextOffset: null,
							},
							generation: 3,
						}),
					)
					.expectNone();

				expect(story.model.reloadError).toBeNull();
				expect(story.model.data?.rows.length).toBe(101);
			}),
	);
});

describe("GraphView HtmlScene", () => {
	it.effect(
		"virtualizes rows, renders ref label variants, and supports selection without git commands (AC-008, AC-009, AC-016)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(120, 0);
				const head = Locator.attr("data-ref-kind", "head");
				const local = Locator.attr("data-ref-kind", "local");
				const remote = Locator.attr("data-ref-kind", "remote");
				const localIcon = HtmlLocator.role("img", { name: "Local branch" });
				const remoteIcon = HtmlLocator.role("img", { name: "Remote branch" });
				commits[1] = makeCommit(1, [commits[2]!.hash], {
					authorName: "Grace Hopper",
					subject: "Release milestone",
				});
				const snapshot: GraphSnapshot = {
					refs: {
						head: {
							kind: "branch",
							name: "main",
							refName: "refs/heads/main",
							commit: commits[0]!.hash,
							isLossyName: false,
						},
						localBranches: [
							{
								name: "main",
								refName: "refs/heads/main",
								target: commits[0]!.hash,
								upstream: {
									refName: "refs/remotes/origin/main",
									shortName: "origin/main",
									remoteName: "origin",
									remoteRef: "refs/heads/main",
								},
								isLossyName: false,
							},
							{
								name: "feature/local-only",
								refName: "refs/heads/feature/local-only",
								target: commits[1].hash,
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
								target: commits[0]!.hash,
								isDefault: true,
								isLossyName: false,
							},
							{
								name: "origin/renovate",
								refName: "refs/remotes/origin/renovate",
								remote: "origin",
								branch: "renovate",
								target: commits[2]!.hash,
								isDefault: false,
								isLossyName: false,
							},
						],
						tags: [
							{
								name: "v1.0.0",
								refName: "refs/tags/v1.0.0",
								target: commits[0]!.hash,
								isAnnotated: true,
							},
						],
					},
					worktrees: [],
					stashes: [],
					history: {
						commits,
						offset: 0,
						pageSize: 5000,
						hasMore: false,
						nextOffset: null,
					},
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-1",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expect(HtmlLocator.role("status"))
					.toHaveText("Loading graph for canopy\u2026")
					.expectExact(
						LoadGraphSnapshot.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(HtmlLocator.role("grid", { name: "canopy commit graph" }))
					.toHaveAttribute("aria-rowcount", "121")
					// 300px viewport = 10 visible rows + 8 overscan = 18 rendered rows (far below 120).
					.expect(
						Locator.and(
							HtmlLocator.role("row"),
							Locator.attr("data-commit-hash"),
						),
					)
					.toHaveCount(18)
					// Grouped head+remote pill and +1 tag overflow on commit 0.
					.expect(head)
					.toHaveAttribute("data-has-remote", "true")
					.expect(head)
					.toHaveText("main")
					.expect(Locator.inside(head, localIcon))
					.toExist()
					.expect(Locator.inside(head, remoteIcon))
					.toExist()
					.expect(Locator.className("ref-pill-more"))
					.toHaveText("+1")
					.expect(Locator.attr("data-ref-kind", "tag"))
					.toHaveText("v1.0.0")
					.expect(local)
					.toHaveText("feature/local-only")
					.expect(Locator.inside(local, localIcon))
					.toExist()
					.expect(Locator.inside(local, remoteIcon))
					.toBeAbsent()
					.expect(remote)
					.toHaveText("origin/renovate")
					.expect(Locator.inside(remote, remoteIcon))
					.toExist()
					.expect(Locator.inside(remote, localIcon))
					.toBeAbsent()
					// Clicking and keyboard navigation select rows and scroll into view with zero git commands.
					.click(Locator.text("Commit message 0"))
					.expectNone()
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toHaveAttribute("aria-selected", "true")
					.keydown(
						Locator.attr("data-commit-hash", commits[0]!.hash),
						"ArrowDown",
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(Locator.attr("data-commit-hash", commits[1].hash))
					.toHaveAttribute("aria-selected", "true")
					// End jumps to the last commit, updates virtualized window, and keeps it selected.
					.keydown(Locator.attr("data-commit-hash", commits[1].hash), "End")
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(Locator.attr("data-commit-hash", commits[119]!.hash))
					.toHaveAttribute("aria-selected", "true")
					// Scrolling back to top keeps the scroller tab-focusable while selection is offscreen.
					.fire(Locator.className("graph-scroll"), "scroll", {
						top: 0,
						left: 0,
					})
					.expectNone()
					.expect(Locator.className("graph-scroll"))
					.toHaveAttribute("tabindex", "0")
					.expect(Locator.attr("data-commit-hash", commits[119]!.hash))
					.toBeAbsent()
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toExist();
			}),
	);

	it.effect(
		"shows detached HEAD pill cleanly on detached commits (AC-009)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(2, 0);
				const snapshot: GraphSnapshot = {
					refs: {
						head: { kind: "detached", commit: commits[0]!.hash },
						localBranches: [],
						remoteBranches: [],
						tags: [],
					},
					worktrees: [],
					stashes: [],
					history: {
						commits,
						offset: 0,
						pageSize: 5000,
						hasMore: false,
						nextOffset: null,
					},
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-detached",
					repositoryName: "detached",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-detached",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(Locator.attr("data-ref-kind", "detached-head"))
					.toHaveText("HEAD");
			}),
	);

	it.effect(
		"renders empty graph state when repository has no commits yet (AC-086)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-empty",
					repositoryName: "empty-repo",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-empty",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot([]),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.expect(HtmlLocator.role("heading", { name: "No commits yet" }))
					.toExist()
					.expect(Locator.text("Branch main has no commits yet."))
					.toExist()
					.click(HtmlLocator.role("button", { name: "Refresh" }))
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-empty",
							generation: 2,
						}),
					)
					.expect(HtmlLocator.role("button", { name: /Refreshing/u }))
					.toBeDisabled()
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot([]),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(HtmlLocator.role("heading", { name: "No commits yet" }))
					.toExist();
			}),
	);

	it.effect(
		"surfaces next-page error inline and retries only when Retry is clicked (AC-093, AC-011)",
		() =>
			Effect.gen(function* () {
				const page1 = makeChainCommits(15, 0);
				const page2 = makeChainCommits(5, 15);
				page1[14] = makeCommit(14, [page2[0]!.hash]);
				const error: CommandError = {
					message: "git log page 2 failed",
					output: "fatal: missing object",
					command: "git log --skip=15",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-next-err",
					repositoryName: "paged-repo",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-next-err",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(page1, {
								hasMore: true,
								nextOffset: 15,
							}),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					// 15 rows = 450px; viewport = 600px immediately triggers page 2.
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-next-err",
							offset: 15,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 600)
					.resolve(
						LoadNextHistoryPage,
						GraphViewMessage.FailedLoadNextPage({ error, generation: 1 }),
					)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/fatal: missing object/u)
					.click(HtmlLocator.role("button", { name: "Retry" }))
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-next-err",
							offset: 15,
							generation: 2,
						}),
					)
					.resolve(
						LoadNextHistoryPage,
						GraphViewMessage.SucceededLoadNextPage({
							page: {
								commits: page2,
								offset: 15,
								pageSize: 15,
								hasMore: false,
								nextOffset: null,
							},
							generation: 2,
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent()
					.expect(HtmlLocator.role("grid", { name: "paged-repo commit graph" }))
					.toHaveAttribute("aria-rowcount", "21");
			}),
	);

	it.effect(
		"keeps failed next-page offset paused after Dismiss across scroll events until Retry",
		() =>
			Effect.gen(function* () {
				const page1 = makeChainCommits(15, 0);
				const error: CommandError = {
					message: "git log page 2 failed",
					output: "fatal: missing object",
					command: "git log --skip=15",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-dismiss",
					repositoryName: "dismiss-repo",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-dismiss",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(page1, {
								hasMore: true,
								nextOffset: 15,
							}),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-dismiss",
							offset: 15,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 600)
					.resolve(
						LoadNextHistoryPage,
						GraphViewMessage.FailedLoadNextPage({ error, generation: 1 }),
					)
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent()
					.expect(
						HtmlLocator.role("button", { name: "Retry loading older commits" }),
					)
					.toExist()
					.fire(Locator.className("graph-scroll"), "scroll", {
						top: 100,
						left: 0,
					})
					.expectNone()
					.click(
						HtmlLocator.role("button", { name: "Retry loading older commits" }),
					)
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-dismiss",
							offset: 15,
							generation: 2,
						}),
					)
					.resolve(
						LoadNextHistoryPage,
						GraphViewMessage.SucceededLoadNextPage({
							page: {
								commits: makeChainCommits(5, 15),
								offset: 15,
								pageSize: 15,
								hasMore: false,
								nextOffset: null,
							},
							generation: 2,
						}),
					)
					.expectNone()
					.expect(
						HtmlLocator.role("grid", { name: "dismiss-repo commit graph" }),
					)
					.toHaveAttribute("aria-rowcount", "21");
			}),
	);

	it.effect(
		"surfaces command error with manual Retry without automatic retry (AC-093)",
		() =>
			Effect.gen(function* () {
				const error: CommandError = {
					message: "git log failed",
					output: "fatal: bad object HEAD",
					command: "git log --topo-order",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-err",
					repositoryName: "broken",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-err",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.FailedLoadSnapshot({ error, generation: 1 }),
					)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/fatal: bad object HEAD/u)
					.click(HtmlLocator.role("button", { name: "Retry" }))
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-err",
							generation: 2,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot([]),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(HtmlLocator.role("heading", { name: "No commits yet" }))
					.toExist();
			}),
	);

	it.effect(
		"mounts CommitDetailPanel when a commit is selected and handles parent/close events",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(4, 0);
				const [first, parent] = commits;
				if (!first || !parent) throw new Error("Missing commits");
				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-detail",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-detail",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.click(Locator.text("Commit message 0"))
					.expectNone()
					.expect(Locator.attr("data-commit-hash", first.hash))
					.toHaveAttribute("aria-selected", "true");

				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-detail:${first.hash}"`,
				);

				scene
					.childEmit(
						CommitDetailPanel,
						`repo-detail:${first.hash}`,
						CommitDetailEvents.RequestedReview(),
					)
					.childEmit(
						CommitDetailPanel,
						`repo-detail:${first.hash}`,
						CommitDetailEvents.SelectedParent({ hash: parent.hash }),
					)
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(Locator.attr("data-commit-hash", parent.hash))
					.toHaveAttribute("aria-selected", "true");
				expect(JSON.stringify(scene.view)).toContain('"reviewOpen":true');
				scene
					.fireDocument("keydown", { key: "Escape" })
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(Locator.attr("data-commit-hash", parent.hash))
					.toHaveAttribute("aria-selected", "true");
				expect(JSON.stringify(scene.view)).toContain('"reviewOpen":false');
				scene
					.childEmit(
						CommitDetailPanel,
						`repo-detail:${parent.hash}`,
						CommitDetailEvents.RequestedReview(),
					)
					.childEmit(
						CommitDetailPanel,
						`repo-detail:${parent.hash}`,
						CommitDetailEvents.RequestedCloseReview(),
					)
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(Locator.attr("data-commit-hash", parent.hash))
					.toHaveAttribute("aria-selected", "true")
					.childEmit(
						CommitDetailPanel,
						`repo-detail:${parent.hash}`,
						CommitDetailEvents.RequestedClose(),
					)
					.expectNone()
					.expect(Locator.attr("data-commit-hash", parent.hash))
					.toHaveAttribute("aria-selected", "false");
			}),
	);

	it.effect(
		"keeps graph, scroll, and selection on background reload error with manual Retry and Dismiss (AC-015, AC-093)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(40, 0);
				const reloadError: CommandError = {
					message: "git log failed",
					output: "fatal: index read error",
					command: "git log --topo-order",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-reload-err",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-reload-err",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.click(Locator.text("Commit message 2"))
					.fire(Locator.className("graph-scroll"), "scroll", {
						top: 60,
						left: 0,
					})
					.expectNone()
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-reload-err",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-reload-err",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.FailedReloadGraph({
							error: reloadError,
							generation: 2,
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/fatal: index read error/u)
					// Existing graph rows and selection remain visible.
					.expect(Locator.attr("data-commit-hash", commitHashAt(commits, 2)))
					.toHaveAttribute("aria-selected", "true")
					.click(HtmlLocator.role("button", { name: "Retry" }))
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-reload-err",
							pageCount: 1,
							generation: 3,
						}),
					);

				const updatedCommits = [
					makeCommit(999, [commitHashAt(commits, 0)], {
						subject: "Refreshed commit",
					}),
					...commits,
				];
				scene
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(updatedCommits),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent()
					.expect(Locator.attr("data-commit-hash", commitHashAt(commits, 2)))
					.toHaveAttribute("aria-selected", "true")
					.expect(HtmlLocator.role("grid", { name: "canopy commit graph" }))
					.toHaveAttribute("aria-rowcount", "42");
			}),
	);

	it.effect(
		"renders branch, detached, missing, and overflow worktree labels and emits WorktreeActivated on click (AC-051, AC-054)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3, 0);
				const snapshot = makeSnapshot(commits, {
					worktrees: [
						{
							path: "/repos/canopy",
							name: "canopy",
							head: commits[0]!.hash,
							branch: "main",
							branchRef: "refs/heads/main",
							isDetached: false,
							isBare: false,
							isLocked: false,
							lockReason: null,
							isMissing: false,
							missingReason: null,
							isCurrent: true,
						},
						{
							path: "/repos/wt-feature",
							name: "wt-feature",
							head: commits[0]!.hash,
							branch: "feat/ui",
							branchRef: "refs/heads/feat/ui",
							isDetached: false,
							isBare: false,
							isLocked: false,
							lockReason: null,
							isMissing: false,
							missingReason: null,
							isCurrent: false,
						},
						{
							path: "/repos/wt-second",
							name: "wt-second",
							head: commits[0]!.hash,
							branch: "feat/second",
							branchRef: "refs/heads/feat/second",
							isDetached: false,
							isBare: false,
							isLocked: false,
							lockReason: null,
							isMissing: false,
							missingReason: null,
							isCurrent: false,
						},
						{
							path: "/repos/wt-detached",
							name: "wt-detached",
							head: commits[1]!.hash,
							branch: null,
							branchRef: null,
							isDetached: true,
							isBare: false,
							isLocked: false,
							lockReason: null,
							isMissing: false,
							missingReason: null,
							isCurrent: false,
						},
						{
							path: "/repos/wt-gone",
							name: "wt-gone",
							head: commits[2]!.hash,
							branch: "feat/gone",
							branchRef: "refs/heads/feat/gone",
							isDetached: false,
							isBare: false,
							isLocked: false,
							lockReason: null,
							isMissing: true,
							missingReason: "gitdir file points to non-existent location",
							isCurrent: false,
						},
					],
				});

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-wt",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-wt",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.expectNone()
					.mounted(ObserveViewportHeight, 600)
					.expect(
						HtmlLocator.role("button", {
							name: "Worktree: wt-feature on feat/ui (/repos/wt-feature)",
						}),
					)
					.toExist()
					.expect(
						HtmlLocator.role("button", {
							name: "Detached worktree: wt-detached (/repos/wt-detached)",
						}),
					)
					.toExist()
					.expect(
						HtmlLocator.role("button", {
							name: "Missing worktree: wt-gone (/repos/wt-gone)",
						}),
					)
					.toHaveAttribute("data-worktree-missing", "true")
					.expect(Locator.attr("aria-label", "2 more refs"))
					.toHaveAttribute("aria-expanded", "false")
					.click(HtmlLocator.role("button", { name: "2 more refs" }))
					.expectNone()
					.expect(HtmlLocator.role("button", { name: "2 more refs" }))
					.toHaveAttribute("aria-expanded", "true")
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expect(HtmlLocator.role("button", { name: "2 more refs" }))
					.toHaveAttribute("aria-expanded", "false")
					.click(HtmlLocator.role("button", { name: "2 more refs" }))
					.expect(HtmlLocator.role("button", { name: "2 more refs" }))
					.toHaveAttribute("aria-expanded", "true")
					.click(
						HtmlLocator.role("button", {
							name: "Worktree: wt-second on feat/second (/repos/wt-second)",
						}),
					)
					.emitted(
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-wt",
							worktree: {
								destination: "canopy",
								name: "wt-second",
								path: "/repos/wt-second",
								isMissing: false,
								missingReason: null,
							},
						}),
					)
					.expect(HtmlLocator.role("button", { name: "2 more refs" }))
					.toHaveAttribute("aria-expanded", "false")
					.click(
						HtmlLocator.role("button", {
							name: "Detached worktree: wt-detached (/repos/wt-detached)",
						}),
					)
					.emitted(
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-wt",
							worktree: {
								destination: "canopy",
								name: "wt-detached",
								path: "/repos/wt-detached",
								isMissing: false,
								missingReason: null,
							},
						}),
					);
			}),
	);

	it.effect(
		"activates focused rows with Enter/Space, closes overflow on click-outside/Escape, and closes detail on Escape",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(2, 0);
				const snapshot: GraphSnapshot = {
					...makeSnapshot(commits),
					refs: {
						head: {
							kind: "branch",
							name: "main",
							refName: "refs/heads/main",
							commit: commits[0]!.hash,
							isLossyName: false,
						},
						localBranches: [
							{
								name: "main",
								refName: "refs/heads/main",
								target: commits[0]!.hash,
								upstream: null,
								isLossyName: false,
							},
						],
						remoteBranches: [],
						tags: [
							{
								name: "v1.0.0",
								refName: "refs/tags/v1.0.0",
								target: commits[0]!.hash,
								isAnnotated: false,
							},
						],
					},
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-kb",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-kb",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(HtmlLocator.role("group", { name: "Additional refs" }))
					.toExist()
					// Enter on nested +N button does not steal activation into row selection.
					.keydown(HtmlLocator.role("button", { name: "1 more refs" }), "Enter")
					.expectIgnored()
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toHaveAttribute("aria-selected", "false")
					// Enter selects row 0 when focused.
					.keydown(Locator.attr("data-commit-hash", commits[0]!.hash), "Enter")
					.expectDefaultPrevented()
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toHaveAttribute("aria-selected", "true")
					// Open overflow popover, then verify no duplicate element keydown steals Escape and document Escape keeps selection.
					.click(HtmlLocator.role("button", { name: "1 more refs" }))
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
					.toHaveAttribute("aria-expanded", "true")
					.keydown(
						HtmlLocator.role("button", { name: "1 more refs" }),
						"Escape",
					)
					.expectIgnored()
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
					.toHaveAttribute("aria-expanded", "false")
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toHaveAttribute("aria-selected", "true")
					// Keyboard-closed popover still opens on pointer hover.
					.fire(Locator.className("ref-overflow"), "pointerenter")
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
					.toHaveAttribute("aria-expanded", "true")
					// Escape dismisses hover popover without closing commit detail underneath, until pointerleave.
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
					.toHaveAttribute("aria-expanded", "false")
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toHaveAttribute("aria-selected", "true")
					.fire(Locator.className("ref-overflow"), "pointerenter")
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
					.toHaveAttribute("aria-expanded", "false")
					.fire(Locator.className("ref-overflow"), "pointerleave")
					.fire(Locator.className("ref-overflow"), "pointerenter")
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
					.toHaveAttribute("aria-expanded", "true")
					.fire(Locator.className("ref-overflow"), "pointerleave")
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
					.toHaveAttribute("aria-expanded", "false")
					// Next Escape clears commit selection and closes detail panel.
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toHaveAttribute("aria-selected", "false")
					// Space selects row 0 and clicking scroll canvas closes open overflow.
					.keydown(Locator.attr("data-commit-hash", commits[0]!.hash), " ")
					.expectDefaultPrevented()
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toHaveAttribute("aria-selected", "true")
					.click(HtmlLocator.role("button", { name: "1 more refs" }))
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
					.toHaveAttribute("aria-expanded", "true")
					.click(Locator.className("graph-scroll"))
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
					.toHaveAttribute("aria-expanded", "false");
			}),
	);

	it.effect(
		"switches popover when hovering another ref row and prunes unmounted hover state on scroll",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(40, 0);
				const snapshot: GraphSnapshot = {
					...makeSnapshot(commits),
					refs: {
						head: {
							kind: "branch",
							name: "main",
							refName: "refs/heads/main",
							commit: commits[0]!.hash,
							isLossyName: false,
						},
						localBranches: [
							{
								name: "main",
								refName: "refs/heads/main",
								target: commits[0]!.hash,
								upstream: null,
								isLossyName: false,
							},
							{
								name: "feat-two",
								refName: "refs/heads/feat-two",
								target: commits[1]!.hash,
								upstream: null,
								isLossyName: false,
							},
						],
						remoteBranches: [],
						tags: [
							{
								name: "v1.0.0",
								refName: "refs/tags/v1.0.0",
								target: commits[0]!.hash,
								isAnnotated: false,
							},
							{
								name: "v2.0.0",
								refName: "refs/tags/v2.0.0",
								target: commits[1]!.hash,
								isAnnotated: false,
							},
						],
					},
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-scroll-hover",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-scroll-hover",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 240)
					// Click row 0 +1 popover, then hover row 1 +1 popover: row 1 wins.
					.click(
						Locator.inside(
							Locator.attr("data-commit-hash", commits[0]!.hash),
							HtmlLocator.role("button", { name: "1 more refs" }),
						),
					)
					.expect(
						Locator.inside(
							Locator.attr("data-commit-hash", commits[0]!.hash),
							HtmlLocator.role("button", { name: "1 more refs" }),
						),
					)
					.toHaveAttribute("aria-expanded", "true")
					.fire(
						Locator.inside(
							Locator.attr("data-commit-hash", commits[1]!.hash),
							Locator.className("ref-overflow"),
						),
						"pointerenter",
					)
					.expect(
						Locator.inside(
							Locator.attr("data-commit-hash", commits[0]!.hash),
							HtmlLocator.role("button", { name: "1 more refs" }),
						),
					)
					.toHaveAttribute("aria-expanded", "false")
					.expect(
						Locator.inside(
							Locator.attr("data-commit-hash", commits[1]!.hash),
							HtmlLocator.role("button", { name: "1 more refs" }),
						),
					)
					.toHaveAttribute("aria-expanded", "true")
					// Select row 0, hover row 1, scroll past row 1 without pointerleave, then Escape closes selection rather than phantom hover, and scrolling back keeps row 1 closed.
					.click(Locator.attr("data-commit-hash", commits[0]!.hash))
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toHaveAttribute("aria-selected", "true")
					.fire(
						Locator.inside(
							Locator.attr("data-commit-hash", commits[1]!.hash),
							Locator.className("ref-overflow"),
						),
						"pointerenter",
					)
					.fire(Locator.className("graph-scroll"), "scroll", {
						top: 900,
						left: 0,
					})
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.fire(Locator.className("graph-scroll"), "scroll", {
						top: 0,
						left: 0,
					})
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toHaveAttribute("aria-selected", "false")
					.expect(
						Locator.inside(
							Locator.attr("data-commit-hash", commits[1]!.hash),
							HtmlLocator.role("button", { name: "1 more refs" }),
						),
					)
					.toHaveAttribute("aria-expanded", "false");
			}),
	);

	it.effect(
		"opens branch context menus on commits and local/overflow branch pills, creates and deletes branches, and reloads graph (AC-034, AC-036)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3, 0);
				const snapshot: GraphSnapshot = {
					...makeSnapshot(commits),
					refs: {
						head: {
							kind: "branch",
							name: "main",
							refName: "refs/heads/main",
							commit: commits[0]!.hash,
							isLossyName: false,
						},
						localBranches: [
							{
								name: "main",
								refName: "refs/heads/main",
								target: commits[0]!.hash,
								upstream: null,
								isLossyName: false,
							},
							{
								name: "feat/overflow",
								refName: "refs/heads/feat/overflow",
								target: commits[0]!.hash,
								upstream: null,
								isLossyName: false,
							},
							{
								name: "feat/other",
								refName: "refs/heads/feat/other",
								target: commits[1]!.hash,
								upstream: null,
								isLossyName: false,
							},
						],
						remoteBranches: [],
						tags: [],
					},
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-branches",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-branches",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					// 1. Right-click commit row -> Create branch here -> confirm -> reload.
					.fire(
						Locator.attr("data-commit-hash", commits[2]!.hash),
						"contextmenu",
						{ x: 100, y: 120 },
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(
						HtmlLocator.role("menuitem", { name: "Create branch here\u2026" }),
					)
					.toExist()
					.expect(Locator.attr("data-branch-action", "delete-local-branch"))
					.toBeAbsent()
					.click(
						HtmlLocator.role("menuitem", { name: "Create branch here\u2026" }),
					)
					.expectNone()
					.childEmit(
						CreateBranchDialog,
						"branch-dialog-1",
						CreateBranchDialogEvents.Confirmed({
							branchName: "feat/from-commit",
							commitHash: commits[2]!.hash,
						}),
					)
					.expectExact(
						CreateBranch.make({
							repositoryId: "repo-branches",
							branchName: "feat/from-commit",
							commitHash: commits[2]!.hash,
							commitSubject: "Commit message 2",
						}),
					)
					.resolve(
						CreateBranch,
						GraphViewMessage.SucceededCreateBranch({
							result: {
								kind: "created",
								branch: "feat/from-commit",
								commit: commits[2]!.hash,
							},
							commitHash: commits[2]!.hash,
							commitSubject: "Commit message 2",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-branches",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					// 2. ArrowDown on focused branch pill keeps row navigation working; Shift+F10 inside +1 overflow opens Delete menu.
					.keydown(Locator.attr("data-branch-name", "main"), "ArrowDown")
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toHaveAttribute("aria-selected", "true")
					.keydown(Locator.attr("data-branch-name", "main"), "ArrowDown")
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(Locator.attr("data-commit-hash", commits[1]!.hash))
					.toHaveAttribute("aria-selected", "true")
					.click(HtmlLocator.role("button", { name: "1 more refs" }))
					.keydown(Locator.attr("data-branch-name", "feat/overflow"), "F10", {
						shift: true,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(
						HtmlLocator.role("menuitem", { name: "Delete feat/overflow" }),
					)
					.toExist()
					.click(HtmlLocator.role("menuitem", { name: "Delete feat/overflow" }))
					.expectNone()
					.childEmit(
						DeleteBranchDialog,
						"branch-dialog-2",
						DeleteBranchDialogEvents.Confirmed({
							branchName: "feat/overflow",
							expectedTipHash: commits[0]!.hash,
							expectedUnreachableCommitCount: 1,
						}),
					)
					.expectExact(
						DeleteLocalBranch.make({
							repositoryId: "repo-branches",
							branchName: "feat/overflow",
							expectedTipHash: commits[0]!.hash,
							expectedUnreachableCommitCount: 1,
						}),
					)
					.resolve(
						DeleteLocalBranch,
						GraphViewMessage.SucceededDeleteBranch({
							result: {
								kind: "deleted",
								branch: "feat/overflow",
								configCleanupError: null,
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-branches",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					);
			}),
	);

	const WORKTREE_OFFER = {
		worktreePath: "/repos/wt",
		paradevWorkspaceId: "ws-1",
		tipHash: "1111111111111111111111111111111111111111",
		unreachableCommitCount: 0,
	};

	it.effect(
		"deletes a worktree then its branch, and says the worktree is gone when the branch is kept",
		() =>
			Effect.gen(function* () {
				const snapshot = makeSnapshot(makeChainCommits(2, 0));
				const story = yield* Story.make(GraphViewNoDeps, {
					repositoryId: "repo-wt",
					repositoryName: "canopy",
				});

				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({ repositoryId: "repo-wt", generation: 1 }),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.send(
						GraphViewMessage.ConfirmedDeleteWorktree({
							branchName: "feat/wt",
							offer: WORKTREE_OFFER,
						}),
					)
					.expectExact(
						DeleteWorktreeAndBranch.make({
							repositoryId: "repo-wt",
							branchName: "feat/wt",
							offer: WORKTREE_OFFER,
						}),
					)
					.resolve(
						DeleteWorktreeAndBranch,
						GraphViewMessage.SucceededDeleteWorktree({
							result: {
								kind: "branchKept",
								branch: "feat/wt",
								error: {
									message:
										"Branch 'feat/wt' is still checked out in a worktree, so it was kept.",
									output: "",
									command: null,
									exitCode: null,
									failureClass: { kind: "Other" },
								},
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-wt",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					);

				expect(story.model.branchError?.note).toBe(
					"The worktree was already deleted. The branch was kept.",
				);

				// A failed deletion may have removed part of the worktree: reload too.
				story
					.send(
						GraphViewMessage.ConfirmedDeleteWorktree({
							branchName: "feat/wt",
							offer: WORKTREE_OFFER,
						}),
					)
					.resolve(
						DeleteWorktreeAndBranch,
						GraphViewMessage.FailedDeleteWorktree({
							error: {
								message: "teardown failed",
								output: "",
								command: null,
								exitCode: 1,
								failureClass: { kind: "Other" },
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-wt",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					);

				expect(story.model.branchError?.action).toBe("Delete worktree");
			}),
	);

	it.effect(
		"disables branch menu actions when busy or when local branch has non-UTF-8 bytes (AC-071)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(2, 0);
				const snapshot: GraphSnapshot = {
					...makeSnapshot(commits),
					refs: {
						head: {
							kind: "branch",
							name: "main",
							refName: "refs/heads/main",
							commit: commits[0]!.hash,
							isLossyName: false,
						},
						localBranches: [
							{
								name: "main",
								refName: "refs/heads/main",
								target: commits[0]!.hash,
								upstream: null,
								isLossyName: false,
							},
							{
								name: "f\uFFFDo",
								refName: "refs/heads/f\uFFFDo",
								target: commits[1]!.hash,
								upstream: null,
								isLossyName: true,
							},
						],
						remoteBranches: [],
						tags: [],
					},
				};
				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-gated",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-other": "fetch" },
					})
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-gated",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.fire(Locator.attr("data-branch-name", "main"), "contextmenu", {
						x: 50,
						y: 50,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					// Operation in another tab does not disable this tab's actions.
					.expect(HtmlLocator.role("menuitem", { name: "Delete main" }))
					.toBeDisabled(false)
					.expect(
						HtmlLocator.role("menuitem", { name: "Create branch here\u2026" }),
					)
					.toBeDisabled(false)
					// Running operation in this tab disables both branch actions.
					.shared(OperationStateKey, {
						runningByRepository: { "repo-gated": "create branch feat/slow" },
					})
					.expect(HtmlLocator.role("menuitem", { name: "Delete main" }))
					.toBeDisabled(true)
					.expect(
						HtmlLocator.role("menuitem", { name: "Create branch here\u2026" }),
					)
					.toBeDisabled(true)
					// Clearing busy restores Delete on valid UTF-8 branches, but lossy non-UTF-8 branch keeps Delete disabled.
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.fire(Locator.attr("data-branch-name", "f\uFFFDo"), "contextmenu", {
						x: 60,
						y: 60,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(HtmlLocator.role("menuitem", { name: "Delete f\uFFFDo" }))
					.toBeDisabled(true)
					.expect(
						HtmlLocator.role("menuitem", { name: "Create branch here\u2026" }),
					)
					.toBeDisabled(false)
					// Arrow navigation works inside open menu and skips disabled items; Escape closes menu and restores opener focus.
					.keydown(
						HtmlLocator.role("menuitem", { name: "Create branch here\u2026" }),
						"ArrowUp",
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(
						HtmlLocator.role("menu", { name: "Branch and commit actions" }),
					)
					.toBeAbsent()
					// Reopen on non-lossy `main` pill and navigate with ArrowDown / Home / End.
					.fire(Locator.attr("data-branch-name", "main"), "contextmenu", {
						x: 50,
						y: 50,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.keydown(
						HtmlLocator.role("menuitem", { name: "Delete main" }),
						"ArrowDown",
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.keydown(
						HtmlLocator.role("menuitem", { name: "Create branch here\u2026" }),
						"Home",
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true });
			}),
	);

	it.effect(
		"reloads on failed branch creation, stale delete confirmation, cross-tab completion, and ignores stale pages (AC-036, AC-037, AC-093)",
		() =>
			Effect.gen(function* () {
				const page1Commits = makeChainCommits(100, 0);
				const page2Commits = makeChainCommits(10, 100);
				const story = yield* Story.make(GraphViewNoDeps, {
					repositoryId: "repo-actions",
					repositoryName: "canopy",
				});

				const hookErr: CommandError = {
					message: "post-checkout hook failed",
					output: "hook exited 1",
					command: "git switch --no-track -c feat/hook 1111^{commit}",
					exitCode: 1,
					failureClass: { kind: "Other" },
				};

				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-actions",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(page1Commits, {
								hasMore: true,
								nextOffset: 100,
							}),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					// 1. Trigger in-flight next-page request (gen 1), then fail create_branch (e.g. post-checkout failure).
					.send(GraphViewMessage.Scrolled({ top: 3000 }))
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-actions",
							offset: 100,
							generation: 1,
						}),
					)
					.keepPending(LoadNextHistoryPage)
					.send(
						GraphViewMessage.RequestedCreateBranch({
							commitHash: page1Commits[0]!.hash,
							commitSubject: "Commit message 0",
						}),
					)
					.keepPending(LoadNextHistoryPage)
					.send(
						GraphViewMessage.ConfirmedCreateBranch({
							branchName: "feat/hook",
							commitHash: page1Commits[0]!.hash,
						}),
					)
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-actions",
							offset: 100,
							generation: 1,
						}),
						CreateBranch.make({
							repositoryId: "repo-actions",
							branchName: "feat/hook",
							commitHash: page1Commits[0]!.hash,
							commitSubject: "Commit message 0",
						}),
					)
					.keepPending(LoadNextHistoryPage)
					.resolve(
						CreateBranch,
						GraphViewMessage.FailedCreateBranch({ error: hookErr }),
					)
					// Must preserve error AND reload snapshot so newly created branch/HEAD shows up.
					.expectExact(
						LoadNextHistoryPage.make({
							repositoryId: "repo-actions",
							offset: 100,
							generation: 1,
						}),
						ReloadGraphPages.make({
							repositoryId: "repo-actions",
							pageCount: 1,
							generation: 2,
						}),
					)
					.keepPending(ReloadGraphPages)
					// Late response from old page generation 1 must be ignored after branch reload.
					.resolve(
						LoadNextHistoryPage,
						GraphViewMessage.SucceededLoadNextPage({
							page: {
								commits: page2Commits,
								offset: 100,
								pageSize: 5000,
								hasMore: false,
								nextOffset: null,
							},
							generation: 1,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-actions",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(page1Commits.slice(0, 2)),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expectNone();

				expect(story.model.data?.commits).toHaveLength(2);
				expect(story.model.branchError).toEqual({
					action: "Create branch",
					error: hookErr,
					note: null,
				});

				// 2. ConfirmationChanged reopens DeleteBranchDialog with updated plan and notice.
				story
					.send(
						GraphViewMessage.ConfirmedDeleteBranch({
							branchName: "feat/stale",
							expectedTipHash: "1111111111111111111111111111111111111111",
							expectedUnreachableCommitCount: 0,
						}),
					)
					.expectExact(
						DeleteLocalBranch.make({
							repositoryId: "repo-actions",
							branchName: "feat/stale",
							expectedTipHash: "1111111111111111111111111111111111111111",
							expectedUnreachableCommitCount: 0,
						}),
					)
					.resolve(
						DeleteLocalBranch,
						GraphViewMessage.SucceededDeleteBranch({
							result: {
								kind: "confirmationChanged",
								branch: "feat/stale",
								tipHash: "2222222222222222222222222222222222222222",
								unreachableCommitCount: 3,
							},
						}),
					)
					.expectNone();

				expect(story.model.branchDialog).toEqual({
					_tag: "DeleteBranch",
					branchName: "feat/stale",
					initialPlan: {
						kind: "confirm",
						branch: "feat/stale",
						tipHash: "2222222222222222222222222222222222222222",
						unreachableCommitCount: 3,
					},
					confirmationChanged: true,
				});

				// 3. Operation completing on OperationStateKey triggers reload even when owned by another view lifetime.
				story
					.shared(OperationStateKey, {
						runningByRepository: {},
						completedRevisionByRepository: { "repo-actions": 5 },
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-actions",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(page1Commits.slice(0, 2)),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					// 4. Worktree offer in delete dialog emits WorktreeActivated.
					.send(
						GraphViewMessage.RequestedOpenWorktreeFromDialog({
							worktree: {
								destination: "paradev",
								name: "wt-feature",
								path: "/repos/wt-feature",
								isMissing: false,
								missingReason: null,
							},
						}),
					)
					.emitted(
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-actions",
							worktree: {
								destination: "paradev",
								name: "wt-feature",
								path: "/repos/wt-feature",
								isMissing: false,
								missingReason: null,
							},
						}),
					);
			}),
	);

	it.effect(
		"surfaces configCleanupError on Deleted and queues reload when operation finishes during initial load",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(2, 0);
				const story = yield* Story.make(GraphViewNoDeps, {
					repositoryId: "repo-init-op",
					repositoryName: "canopy",
				});

				// Operation finishes while initial LoadGraphSnapshot is still in flight -> reload follows snapshot.
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-init-op",
							generation: 1,
						}),
					)
					.keepPending(LoadGraphSnapshot)
					.shared(OperationStateKey, {
						runningByRepository: {},
						completedRevisionByRepository: { "repo-init-op": 2 },
					})
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-init-op",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expectNone();

				const cleanupError: CommandError = {
					message:
						"Deleted local branch 'feat/warn', but could not remove its git config section",
					output: "error: could not lock config file .git/config",
					command: "git config --local --remove-section branch.feat/warn",
					exitCode: 255,
					failureClass: { kind: "Other" },
				};
				story
					.send(
						GraphViewMessage.SucceededDeleteBranch({
							result: {
								kind: "deleted",
								branch: "feat/warn",
								configCleanupError: cleanupError,
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-init-op",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expectNone();

				expect(story.model.branchError).toEqual({
					action: "Delete branch",
					error: cleanupError,
					note: null,
				});
			}),
	);

	it.effect(
		"shows working-copy node above HEAD when dirty, hides when clean, and opens WorkingCopyPanel on selection (AC-017, AC-018)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3, 0);
				const dirtyStatus: WorkingCopyStatus = {
					entries: [
						{
							path: "src/app.ts",
							oldPath: null,
							pathBytes: Array.from(new TextEncoder().encode("src/app.ts")),
							oldPathBytes: null,
							changeType: "modified",
							side: "unstaged",
							conflicted: false,
						},
						{
							path: "notes.txt",
							oldPath: null,
							pathBytes: Array.from(new TextEncoder().encode("notes.txt")),
							oldPathBytes: null,
							changeType: "untracked",
							side: "unstaged",
							conflicted: false,
						},
						{
							path: "README.md",
							oldPath: null,
							pathBytes: Array.from(new TextEncoder().encode("README.md")),
							oldPathBytes: null,
							changeType: "added",
							side: "staged",
							conflicted: false,
						},
					],
					changedFileCount: 3,
					operation: "none",
					operationIdentity: null,
					canSkipOperation: false,
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-wc",
					repositoryName: "canopy",
				});

				const wcRow = Locator.attr("data-row-kind", "working-copy");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-wc",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: dirtyStatus,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(wcRow)
					.toExist()
					.expect(wcRow)
					.toHaveAttribute("aria-rowindex", "2")
					.expect(wcRow)
					.toHaveText("Working copy · 3 changed files")
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toHaveAttribute("aria-rowindex", "3")
					.click(wcRow)
					.expectNone()
					.expect(wcRow)
					.toHaveAttribute("aria-selected", "true");

				expect(JSON.stringify(scene.view)).toContain(
					'"key":"repo-wc:working-copy"',
				);
				expect(JSON.stringify(scene.view)).toContain('"changedFileCount":3');
				expect(JSON.stringify(scene.view)).toContain(
					`"headCommitHash":"${commits[0]!.hash}"`,
				);
				expect(JSON.stringify(scene.view)).toContain('"statusRevision":1');

				scene
					.childEmit(
						WorkingCopyPanel,
						"repo-wc:working-copy",
						WorkingCopyPanelEvents.MutatedWorkingCopy(),
					)
					.expectNone()
					.shared(OperationStateKey, {
						runningByRepository: {},
						completedRevisionByRepository: { "repo-wc": 1 },
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-wc",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: dirtyStatus,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.childEmit(
						WorkingCopyPanel,
						"repo-wc:working-copy",
						WorkingCopyPanelEvents.Committed({
							hash: commits[0]!.hash,
							amended: false,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-wc",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: dirtyStatus,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.childEmit(
						WorkingCopyPanel,
						"repo-wc:working-copy",
						WorkingCopyPanelEvents.RequestedClose(),
					)
					.expect(wcRow)
					.toHaveAttribute("aria-selected", "false");
			}),
	);

	it.effect(
		"reloads working-copy node and keeps selection on repository-changed, clearing when clean even with more pages (AC-015)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(100, 0);
				const initialDirty: WorkingCopyStatus = {
					entries: [
						makeTestWorkingCopyEntry("src/main.ts", "unstaged", "modified"),
					],
					changedFileCount: 1,
					operation: "none",
					operationIdentity: null,
					canSkipOperation: false,
				};
				const stagedAfterAdd: WorkingCopyStatus = {
					entries: [
						makeTestWorkingCopyEntry("src/main.ts", "staged", "modified"),
					],
					changedFileCount: 1,
					operation: "none",
					operationIdentity: null,
					canSkipOperation: false,
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-wc-reload",
					repositoryName: "canopy",
				});
				const wcRow = Locator.attr("data-row-kind", "working-copy");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-wc-reload",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits, {
								hasMore: true,
								nextOffset: 100,
							}),
							workingCopy: initialDirty,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(wcRow)
					.toHaveText("Working copy · 1 changed file")
					.click(wcRow)
					.expect(wcRow)
					.toHaveAttribute("aria-selected", "true")
					// External `git add` triggers repository-changed: file moves to staged, selection stays.
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-wc-reload",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-wc-reload",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits, {
								hasMore: true,
								nextOffset: 100,
							}),
							extraPages: [],
							workingCopy: stagedAfterAdd,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(wcRow)
					.toHaveAttribute("aria-selected", "true");

				expect(JSON.stringify(scene.view)).toContain('"side":"staged"');

				// Working copy becomes clean: node disappears and selection clears even while hasMore is true.
				scene
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-wc-reload",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-wc-reload",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits, {
								hasMore: true,
								nextOffset: 100,
							}),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expect(wcRow)
					.toBeAbsent();

				expect(JSON.stringify(scene.view)).not.toContain(
					'"key":"repo-wc-reload:working-copy"',
				);
			}),
	);

	it.effect(
		"shows working-copy node alone in a repository with no commits yet and falls back to empty state when clean (AC-086)",
		() =>
			Effect.gen(function* () {
				const unbornDirty: WorkingCopyStatus = {
					entries: [
						{
							path: "README.md",
							oldPath: null,
							pathBytes: Array.from(new TextEncoder().encode("README.md")),
							oldPathBytes: null,
							changeType: "untracked",
							side: "unstaged",
							conflicted: false,
						},
					],
					changedFileCount: 1,
					operation: "none",
					operationIdentity: null,
					canSkipOperation: false,
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-unborn",
					repositoryName: "canopy",
				});
				const wcRow = Locator.attr("data-row-kind", "working-copy");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-unborn",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot([]),
							workingCopy: unbornDirty,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(HtmlLocator.role("heading", { name: "No commits yet" }))
					.toBeAbsent()
					.expect(wcRow)
					.toExist()
					.expect(wcRow)
					.toHaveText("Working copy · 1 changed file")
					.click(wcRow)
					.expect(wcRow)
					.toHaveAttribute("aria-selected", "true")
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-unborn",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-unborn",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot([]),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(wcRow)
					.toBeAbsent()
					.expect(HtmlLocator.role("heading", { name: "No commits yet" }))
					.toExist();
			}),
	);

	it.effect(
		"keeps graph history visible when working-copy status fails and allows dismissing or retrying",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(4, 0);
				const wcError: CommandError = {
					message: "fatal: broken submodule .git",
					output: "fatal: broken submodule .git",
					command: "git status --porcelain=v2 -z",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-wc-err",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-wc-err",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: wcError,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/fatal: broken submodule \.git/u)
					.expect(Locator.text("Commit message 0"))
					.toExist()
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"clears selected working-copy entry when removed on reload so re-adding it does not re-select",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(4, 0);
				const entryA = makeTestWorkingCopyEntry(
					"src/a.ts",
					"unstaged",
					"modified",
				);
				const entryB = makeTestWorkingCopyEntry(
					"src/b.ts",
					"unstaged",
					"modified",
				);
				const keyA = workingCopyEntryKey(entryA);

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-wc-entry-sel",
					repositoryName: "canopy",
				});
				const wcRow = Locator.attr("data-row-kind", "working-copy");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-wc-entry-sel",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: {
								entries: [entryA, entryB],
								changedFileCount: 2,
								operation: "none",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.click(wcRow)
					.childEmit(
						WorkingCopyPanel,
						"repo-wc-entry-sel:working-copy",
						WorkingCopyPanelEvents.SelectedEntry({ entryKey: keyA }),
					);

				expect(JSON.stringify(scene.view)).toContain(
					`"selectedEntryKey":"${keyA}"`,
				);

				// Reload removes entryA while keeping entryB: selectedEntryKey must clear.
				scene
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-wc-entry-sel",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-wc-entry-sel",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [entryB],
								changedFileCount: 1,
								operation: "none",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 2,
						}),
					);

				expect(JSON.stringify(scene.view)).toContain('"selectedEntryKey":null');

				// Re-adding entryA on a subsequent reload must NOT resurrect the stale selection.
				scene
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-wc-entry-sel",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-wc-entry-sel",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [entryA, entryB],
								changedFileCount: 2,
								operation: "none",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 3,
						}),
					);

				expect(JSON.stringify(scene.view)).toContain('"selectedEntryKey":null');
			}),
	);

	it.effect(
		"preserves working-copy node and entry selection when status refresh fails during reload",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(4, 0);
				const entryA = makeTestWorkingCopyEntry(
					"src/a.ts",
					"unstaged",
					"modified",
				);
				const keyA = workingCopyEntryKey(entryA);
				const wcError: CommandError = {
					message: "fatal: broken submodule .git",
					output: "fatal: broken submodule .git",
					command: "git status --porcelain=v2 -z",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-wc-reload-err",
					repositoryName: "canopy",
				});
				const wcRow = Locator.attr("data-row-kind", "working-copy");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-wc-reload-err",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: {
								entries: [entryA],
								changedFileCount: 1,
								operation: "none",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.click(wcRow)
					.childEmit(
						WorkingCopyPanel,
						"repo-wc-reload-err:working-copy",
						WorkingCopyPanelEvents.SelectedEntry({ entryKey: keyA }),
					)
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-wc-reload-err",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-wc-reload-err",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: wcError,
							generation: 2,
						}),
					)
					.expect(wcRow)
					.toHaveAttribute("aria-selected", "true")
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/fatal: broken submodule \.git/u);

				expect(JSON.stringify(scene.view)).toContain(
					`"selectedEntryKey":"${keyA}"`,
				);
			}),
	);

	it.effect(
		"reloads graph once on operation completion after discard and suppresses Escape while working-copy dialog is open",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3, 0);
				const entryA = makeTestWorkingCopyEntry(
					"src/a.ts",
					"unstaged",
					"modified",
				);

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-wc-discard",
					repositoryName: "canopy",
				});
				const wcRow = Locator.attr("data-row-kind", "working-copy");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-wc-discard",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: {
								entries: [entryA],
								changedFileCount: 1,
								operation: "none",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.click(wcRow)
					.childEmit(
						WorkingCopyPanel,
						"repo-wc-discard:working-copy",
						WorkingCopyPanelEvents.DialogOpenChanged({ open: true }),
					)
					.expect(wcRow)
					.toHaveAttribute("aria-selected", "true")
					.childEmit(
						WorkingCopyPanel,
						"repo-wc-discard:working-copy",
						WorkingCopyPanelEvents.DialogOpenChanged({ open: false }),
					)
					.shared(OperationStateKey, {
						runningByRepository: {},
						completedRevisionByRepository: { "repo-wc-discard": 2 },
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-wc-discard",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expectNone()
					.expect(wcRow)
					.toBeAbsent();

				const openSubs = graphSubscriptions({
					...createInitialGraphModel(),
					selectedRowId: WORKING_COPY_ROW_ID,
					workingCopyDialogOpen: true,
				});
				expect(openSubs[1]).toBe(false);
				const closedSubs = graphSubscriptions({
					...createInitialGraphModel(),
					selectedRowId: WORKING_COPY_ROW_ID,
					workingCopyDialogOpen: false,
				});
				expect(closedSubs[1]).not.toBe(false);

				// Verify Escape shortcut resumes once working-copy dialog closes.
				const escapeScene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-wc-escape",
					repositoryName: "canopy",
				});
				escapeScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-wc-escape",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: {
								entries: [entryA],
								changedFileCount: 1,
								operation: "none",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.click(wcRow)
					.childEmit(
						WorkingCopyPanel,
						"repo-wc-escape:working-copy",
						WorkingCopyPanelEvents.DialogOpenChanged({ open: true }),
					)
					.expect(wcRow)
					.toHaveAttribute("aria-selected", "true")
					.childEmit(
						WorkingCopyPanel,
						"repo-wc-escape:working-copy",
						WorkingCopyPanelEvents.DialogOpenChanged({ open: false }),
					)
					.fireDocument("keydown", { key: "Escape" })
					.expect(wcRow)
					.toHaveAttribute("aria-selected", "false");
			}),
	);

	it.effect(
		"renders stash nodes attached to base commits and supports inspecting and jumping to base commit (AC-026)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3, 0);
				const baseCommit = commits[1]!;
				const stash: StashEntry = {
					hash: "aaaa000000000000000000000000000000000001",
					baseCommit: baseCommit.hash,
					message: "WIP on main: feature draft",
					timestamp: 1_733_600_250,
					selector: "refs/stash@{0}",
				};
				const snapshot = makeSnapshot(commits, { stashes: [stash] });

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-stash-view",
					repositoryName: "canopy",
				});

				const stashRow = Locator.attr("data-stash-hash", stash.hash);
				const baseRow = Locator.attr("data-commit-hash", baseCommit.hash);

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-stash-view",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(stashRow)
					.toExist()
					.expect(Locator.inside(stashRow, Locator.text("Stash")))
					.toExist()
					.expect(
						Locator.inside(
							stashRow,
							Locator.text("WIP on main: feature draft"),
						),
					)
					.toExist()
					.click(stashRow)
					.expect(stashRow)
					.toHaveAttribute("aria-selected", "true")
					.childEmit(
						StashDetailPanel,
						`repo-stash-view:stash:${stashNodeId(stash)}`,
						StashDetailPanelEvents.SelectedBaseCommit({
							hash: baseCommit.hash,
						}),
					)
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(baseRow)
					.toHaveAttribute("aria-selected", "true");
			}),
	);

	it.effect(
		"stashes working copy from panel and context menu and shows the new stash node (AC-027)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(2, 0);
				const dirtyStatus: WorkingCopyStatus = {
					entries: [
						{
							path: "dirty.ts",
							oldPath: null,
							pathBytes: Array.from(new TextEncoder().encode("dirty.ts")),
							oldPathBytes: null,
							changeType: "modified",
							side: "unstaged",
							conflicted: false,
						},
					],
					changedFileCount: 1,
					operation: "none",
					operationIdentity: null,
					canSkipOperation: false,
				};
				const newStash: StashEntry = {
					hash: "bbbb000000000000000000000000000000000002",
					baseCommit: commits[0]!.hash,
					message: "WIP on main: dirty",
					timestamp: 1_733_600_300,
					selector: "refs/stash@{0}",
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-stash-create",
					repositoryName: "canopy",
				});

				const wcRow = Locator.attr("data-row-kind", "working-copy");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-stash-create",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: dirtyStatus,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.click(wcRow)
					.childEmit(
						WorkingCopyPanel,
						"repo-stash-create:working-copy",
						WorkingCopyPanelEvents.RequestedStash(),
					)
					.expectExact(
						CreateStash.make({
							repositoryId: "repo-stash-create",
							message: null,
						}),
					)
					.resolve(
						CreateStash,
						GraphViewMessage.SucceededCreateStash({
							result: { kind: "created", stash: newStash },
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-stash-create",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits, { stashes: [newStash] }),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(wcRow)
					.toBeAbsent()
					.expect(Locator.attr("data-stash-hash", newStash.hash))
					.toExist();

				// Also verify opening the working-copy context menu runs CreateStash.
				const sceneMenu = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-stash-wc-menu",
					repositoryName: "canopy",
				});
				sceneMenu
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-stash-wc-menu",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: dirtyStatus,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.fire(wcRow, "contextmenu", { x: 40, y: 40 })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(HtmlLocator.role("menuitem", { name: "Stash changes" }))
					.expectExact(
						CreateStash.make({
							repositoryId: "repo-stash-wc-menu",
							message: null,
						}),
					)
					.resolve(
						CreateStash,
						GraphViewMessage.SucceededCreateStash({
							result: { kind: "created", stash: newStash },
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-stash-wc-menu",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits, { stashes: [newStash] }),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(Locator.attr("data-stash-hash", newStash.hash))
					.toExist();
			}),
	);

	it.effect(
		"applies, pops, handles dirty-tree refusal, and drops stashes behind confirmation (AC-028, AC-030, AC-081, AC-093)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(2, 0);
				const stash: StashEntry = {
					hash: "cccc000000000000000000000000000000000003",
					baseCommit: commits[0]!.hash,
					message: "On main: saved stash",
					timestamp: 1_733_600_400,
					selector: "refs/stash@{0}",
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-stash-ops",
					repositoryName: "canopy",
				});

				const stashRow = Locator.attr("data-stash-hash", stash.hash);

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-stash-ops",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits, { stashes: [stash] }),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.fire(stashRow, "contextmenu", { x: 80, y: 80 })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(HtmlLocator.role("menuitem", { name: "Apply stash" }))
					.expectExact(
						ApplyStash.make({
							repositoryId: "repo-stash-ops",
							stashHash: stash.hash,
							stashSelector: stash.selector,
							stashMessage: stash.message,
						}),
					)
					.resolve(
						ApplyStash,
						GraphViewMessage.SucceededApplyStash({
							actionLabel: "Apply stash",
							result: {
								kind: "refusedDirtyWorkingCopy",
								changedFileCount: 1,
								reason:
									"The working copy has uncommitted changes. The working copy must be clean before applying or popping a stash.",
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-stash-ops",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits, { stashes: [stash] }),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/The working copy must be clean before applying/u)
					// Pop stash via context menu.
					.fire(stashRow, "contextmenu", { x: 80, y: 80 })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(HtmlLocator.role("menuitem", { name: "Pop stash" }))
					.expectExact(
						PopStash.make({
							repositoryId: "repo-stash-ops",
							stashHash: stash.hash,
							stashSelector: stash.selector,
							stashMessage: stash.message,
						}),
					)
					.resolve(
						PopStash,
						GraphViewMessage.SucceededApplyStash({
							actionLabel: "Pop stash",
							result: { kind: "applied", hash: stash.hash, dropped: true },
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-stash-ops",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits, { stashes: [stash] }),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					// Drop stash opens confirmation dialog; cancel runs nothing; confirm runs DropStash.
					.fire(stashRow, "contextmenu", { x: 80, y: 80 })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(HtmlLocator.role("menuitem", { name: "Drop stash\u2026" }))
					.childEmit(
						DropStashDialog,
						"drop-stash-dialog-1",
						DropStashDialogEvents.Closed(),
					)
					.fire(stashRow, "contextmenu", { x: 80, y: 80 })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(HtmlLocator.role("menuitem", { name: "Drop stash\u2026" }))
					.childEmit(
						DropStashDialog,
						"drop-stash-dialog-2",
						DropStashDialogEvents.Confirmed({
							stashHash: stash.hash,
							stashSelector: stash.selector,
							stashMessage: stash.message,
						}),
					)
					.expectExact(
						DropStash.make({
							repositoryId: "repo-stash-ops",
							stashHash: stash.hash,
							stashSelector: stash.selector,
							stashMessage: stash.message,
						}),
					)
					.resolve(
						DropStash,
						GraphViewMessage.FailedDropStash({
							error: {
								message: "git stash drop failed",
								output: "error: unable to drop",
								command: "git stash drop stash@{0}",
								exitCode: 1,
								failureClass: { kind: "Other" },
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-stash-ops",
							pageCount: 1,
							generation: 4,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits, { stashes: [stash] }),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 4,
						}),
					)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/git stash drop failed/u);
			}),
	);

	it.effect(
		"disables stash context menu actions while an operation is running in the tab (AC-071)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(2, 0);
				const stash: StashEntry = {
					hash: "dddd000000000000000000000000000000000004",
					baseCommit: commits[0]!.hash,
					message: "On main: gated stash",
					timestamp: 1_733_600_500,
					selector: "refs/stash@{0}",
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-stash-gate",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-stash-gate": "commit changes" },
					})
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-stash-gate",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits, { stashes: [stash] }),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.fire(Locator.attr("data-stash-hash", stash.hash), "contextmenu", {
						x: 50,
						y: 50,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(HtmlLocator.role("menuitem", { name: "Apply stash" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("menuitem", { name: "Pop stash" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("menuitem", { name: "Drop stash\u2026" }))
					.toBeDisabled();
			}),
	);

	it("attaches stashes whose base commit lands on page 2 when page 2 loads", () => {
		const page1Commits = makeChainCommits(2, 0);
		const page2Commits = makeChainCommits(2, 2);
		page1Commits[1] = makeCommit(1, [page2Commits[0]!.hash]);
		const page2Stash: StashEntry = {
			hash: "eeee000000000000000000000000000000000005",
			baseCommit: page2Commits[1]!.hash,
			message: "WIP on page 2",
			timestamp: 1_733_600_600,
			selector: "refs/stash@{0}",
		};

		const initial = buildInitialGraphData(
			makeSnapshot(page1Commits, {
				hasMore: true,
				nextOffset: 2,
				stashes: [page2Stash],
			}),
		);
		expect(
			initial.rows.some((row) => row.id === `stash:${stashNodeId(page2Stash)}`),
		).toBe(false);

		const afterPage2 = applyNextPageLoaded(initial, {
			commits: page2Commits,
			offset: 2,
			pageSize: 2,
			hasMore: false,
			nextOffset: null,
		});
		const stashIndex = afterPage2.rows.findIndex(
			(row) => row.id === `stash:${stashNodeId(page2Stash)}`,
		);
		const baseIndex = afterPage2.rows.findIndex(
			(row) => row.id === page2Commits[1]!.hash,
		);
		expect(stashIndex).toBeGreaterThan(-1);
		expect(stashIndex).toBeLessThan(baseIndex);
	});

	it.effect(
		"gives duplicate stash commit hashes distinct rows and targets the chosen reflog entry",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(2, 0);
				const sharedHash = "ffff000000000000000000000000000000000006";
				const newerStash: StashEntry = {
					hash: sharedHash,
					baseCommit: commits[0]!.hash,
					message: "newer duplicate",
					timestamp: 1_733_600_700,
					selector: "refs/stash@{0}",
				};
				const olderStash: StashEntry = {
					hash: sharedHash,
					baseCommit: commits[0]!.hash,
					message: "older duplicate",
					timestamp: 1_733_600_650,
					selector: "refs/stash@{2}",
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-stash-dup",
					repositoryName: "canopy",
				});

				const olderRow = Locator.attr("data-stash-selector", "refs/stash@{2}");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-stash-dup",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits, {
								stashes: [newerStash, olderStash],
							}),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(Locator.attr("data-stash-hash", sharedHash))
					.toHaveCount(2)
					.click(olderRow)
					.expect(olderRow)
					.toHaveAttribute("aria-selected", "true")
					.childEmit(
						StashDetailPanel,
						`repo-stash-dup:stash:${stashNodeId(olderStash)}`,
						StashDetailPanelEvents.RequestedDrop({
							stashHash: olderStash.hash,
							stashSelector: olderStash.selector,
							stashMessage: olderStash.message,
						}),
					)
					.childEmit(
						DropStashDialog,
						"drop-stash-dialog-1",
						DropStashDialogEvents.Confirmed({
							stashHash: olderStash.hash,
							stashSelector: olderStash.selector,
							stashMessage: olderStash.message,
						}),
					)
					.expectExact(
						DropStash.make({
							repositoryId: "repo-stash-dup",
							stashHash: sharedHash,
							stashSelector: "refs/stash@{2}",
							stashMessage: "older duplicate",
						}),
					)
					.resolve(
						DropStash,
						GraphViewMessage.SucceededDropStash({
							result: {
								kind: "dropped",
								hash: sharedHash,
								message: "older duplicate",
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-stash-dup",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits, {
								stashes: [newerStash],
							}),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(Locator.attr("data-stash-hash", sharedHash))
					.toHaveCount(1)
					.expect(olderRow)
					.toBeAbsent();
			}),
	);

	it.effect(
		"opens conflict view from notice bar, suppresses Escape, and closes on RequestedClose",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3);
				const conflictA = makeTestWorkingCopyEntry(
					"src/a.ts",
					"unstaged",
					"conflicted",
				);
				const conflictB = makeTestWorkingCopyEntry(
					"src/b.ts",
					"unstaged",
					"conflicted",
				);
				const keyA = workingCopyEntryKey(conflictA);
				const wcRow = Locator.attr("data-row-kind", "working-copy");
				const notice = HtmlLocator.role("region", { name: "Conflicts" });

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-conflict-notice",
					repositoryName: "canopy",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-conflict-notice",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: {
								entries: [conflictA, conflictB],
								changedFileCount: 2,
								operation: "none",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.click(wcRow)
					.expect(wcRow)
					.toHaveAttribute("aria-selected", "true")
					.expect(notice)
					.toHaveText(/2 conflicted files need resolution\./u)
					.click(HtmlLocator.role("button", { name: "Resolve conflicts" }));

				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-conflict-notice:conflict:${keyA}"`,
				);
				expect(
					graphSubscriptions({
						...createInitialGraphModel(),
						selectedRowId: WORKING_COPY_ROW_ID,
						conflictViewOpen: true,
					})[1],
				).toBe(false);

				scene
					.childEmit(
						ConflictView,
						`repo-conflict-notice:conflict:${keyA}`,
						ConflictViewEvents.RequestedClose(),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(notice)
					.toExist()
					.fireDocument("keydown", { key: "Escape" })
					.expect(wcRow)
					.toHaveAttribute("aria-selected", "false");

				expect(JSON.stringify(scene.view)).not.toContain(
					"repo-conflict-notice:conflict:",
				);
			}),
	);

	it.effect(
		"opens conflict view when selecting a conflicted entry, advances to next remaining file, and closes when clean",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3);
				const conflictA = makeTestWorkingCopyEntry(
					"src/a.ts",
					"unstaged",
					"conflicted",
				);
				const conflictB = makeTestWorkingCopyEntry(
					"src/b.ts",
					"unstaged",
					"conflicted",
				);
				const keyA = workingCopyEntryKey(conflictA);
				const keyB = workingCopyEntryKey(conflictB);
				const wcRow = Locator.attr("data-row-kind", "working-copy");

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-conflict-wc",
					repositoryName: "canopy",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-conflict-wc",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: {
								entries: [conflictA, conflictB],
								changedFileCount: 2,
								operation: "rebase",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.click(wcRow)
					.childEmit(
						WorkingCopyPanel,
						"repo-conflict-wc:working-copy",
						WorkingCopyPanelEvents.SelectedEntry({ entryKey: keyA }),
					);

				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-conflict-wc:conflict:${keyA}"`,
				);

				scene.childEmit(
					ConflictView,
					`repo-conflict-wc:conflict:${keyA}`,
					ConflictViewEvents.SelectedFile({ entryKey: keyB }),
				);
				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-conflict-wc:conflict:${keyB}"`,
				);

				scene
					.childEmit(
						ConflictView,
						`repo-conflict-wc:conflict:${keyB}`,
						ConflictViewEvents.ResolvedFile({
							path: "src/b.ts",
							remainingConflictCount: 1,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-conflict-wc",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [conflictA],
								changedFileCount: 1,
								operation: "rebase",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 2,
						}),
					);

				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-conflict-wc:conflict:${keyA}"`,
				);

				scene
					.childEmit(
						ConflictView,
						`repo-conflict-wc:conflict:${keyA}`,
						ConflictViewEvents.ResolvedFile({
							path: "src/a.ts",
							remainingConflictCount: 0,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-conflict-wc",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(HtmlLocator.role("region", { name: "Conflicts" }))
					.toBeAbsent();

				expect(JSON.stringify(scene.view)).not.toContain(
					"repo-conflict-wc:conflict:",
				);
			}),
	);

	it.effect(
		"caches conflict drafts across file switches and close/reopen, and surfaces refresh errors in conflict workspace",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3);
				const conflictA = makeTestWorkingCopyEntry(
					"src/a.ts",
					"unstaged",
					"conflicted",
				);
				const conflictB = makeTestWorkingCopyEntry(
					"src/b.ts",
					"unstaged",
					"conflicted",
				);
				const keyA = workingCopyEntryKey(conflictA);
				const keyB = workingCopyEntryKey(conflictB);
				const wcError: CommandError = {
					message: "status refresh failed",
					output: "fatal: failed to read working tree",
					command: "git status",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-conflict-draft",
					repositoryName: "canopy",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-conflict-draft",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: {
								entries: [conflictA, conflictB],
								changedFileCount: 2,
								operation: "merge",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.click(HtmlLocator.role("button", { name: "Resolve conflicts" }));

				const sampleDraft = {
					blocks: {
						"0": {
							_tag: "Chosen" as const,
							choice: "current" as const,
							text: "saved-choice",
						},
					},
					contextEdits: {},
					conflictCount: 1,
					highlightedUnresolvedBlock: null,
					unresolvedNotice: null,
				};

				scene
					.childEmit(
						ConflictView,
						`repo-conflict-draft:conflict:${keyA}`,
						ConflictViewEvents.DraftChanged({
							entryKey: keyA,
							version: "v1|a",
							draft: sampleDraft,
						}),
					)
					.childEmit(
						ConflictView,
						`repo-conflict-draft:conflict:${keyA}`,
						ConflictViewEvents.SelectedFile({ entryKey: keyB }),
					);
				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-conflict-draft:conflict:${keyB}"`,
				);

				scene
					.childEmit(
						ConflictView,
						`repo-conflict-draft:conflict:${keyB}`,
						ConflictViewEvents.RequestedClose(),
					)
					.mounted(ObserveViewportHeight, 300)
					.click(HtmlLocator.role("button", { name: "Resolve conflicts" }));

				scene.childEmit(
					ConflictView,
					`repo-conflict-draft:conflict:${keyB}`,
					ConflictViewEvents.SelectedFile({ entryKey: keyA }),
				);
				expect(JSON.stringify(scene.view)).toContain('"version":"v1|a"');
				expect(JSON.stringify(scene.view)).toContain('"saved-choice"');

				scene
					.childEmit(
						ConflictView,
						`repo-conflict-draft:conflict:${keyA}`,
						ConflictViewEvents.ResolvedFile({
							path: "src/a.ts",
							remainingConflictCount: 1,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-conflict-draft",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: wcError,
							generation: 2,
						}),
					)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/status refresh failed/u)
					.expect(HtmlLocator.role("button", { name: "Retry" }))
					.toExist();
			}),
	);

	it.effect(
		"checks out local and remote branches on double-click and menu, gating actions while busy (AC-031, AC-032, AC-071)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3, 0);
				const snapshot: GraphSnapshot = {
					...makeSnapshot(commits),
					refs: {
						head: {
							kind: "branch",
							name: "main",
							refName: "refs/heads/main",
							commit: commits[0]!.hash,
							isLossyName: false,
						},
						localBranches: [
							{
								name: "main",
								refName: "refs/heads/main",
								target: commits[0]!.hash,
								upstream: null,
								isLossyName: false,
							},
							{
								name: "feat/local",
								refName: "refs/heads/feat/local",
								target: commits[1]!.hash,
								upstream: null,
								isLossyName: false,
							},
							{
								name: "feat/overflow-local",
								refName: "refs/heads/feat/overflow-local",
								target: commits[1]!.hash,
								upstream: null,
								isLossyName: false,
							},
						],
						remoteBranches: [
							{
								name: "origin/feat/remote",
								refName: "refs/remotes/origin/feat/remote",
								remote: "origin",
								branch: "feat/remote",
								target: commits[2]!.hash,
								isDefault: false,
								isLossyName: false,
							},
							{
								name: "origin/feat/local",
								refName: "refs/remotes/origin/feat/local",
								remote: "origin",
								branch: "feat/local",
								target: commits[2]!.hash,
								isDefault: false,
								isLossyName: false,
							},
							{
								name: "origin/literal-\uFFFD",
								refName: "refs/remotes/origin/literal-\uFFFD",
								remote: "origin",
								branch: "literal-\uFFFD",
								target: commits[2]!.hash,
								isDefault: false,
								isLossyName: false,
							},
						],
						tags: [],
					},
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-checkout",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-checkout",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					// Context menu on HEAD branch does not offer Checkout; double-clicking HEAD has no handler.
					.fire(Locator.attr("data-branch-name", "main"), "contextmenu", {
						x: 20,
						y: 20,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(HtmlLocator.role("menuitem", { name: "Checkout main" }))
					.toBeAbsent()
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					// Double-clicking non-HEAD local branch runs CheckoutBranch.
					.fire(Locator.attr("data-branch-name", "feat/local"), "dblclick", {
						x: 10,
						y: 10,
					})
					.expectExact(
						CheckoutBranch.make({
							repositoryId: "repo-checkout",
							target: { kind: "local", branch: "feat/local" },
						}),
					)
					.resolve(
						CheckoutBranch,
						GraphViewMessage.SucceededCheckoutBranch({
							target: { kind: "local", branch: "feat/local" },
							result: {
								branch: "feat/local",
								createdTracking: null,
								hookError: null,
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-checkout",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					// Context menu on remote-only branch offers Checkout <remote>/<branch>, Escape restores focus.
					.fire(
						Locator.attr("data-remote-branch", "origin/feat/remote"),
						"contextmenu",
						{ x: 40, y: 80 },
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(
						HtmlLocator.role("menuitem", {
							name: "Checkout origin/feat/remote",
						}),
					)
					.toBeDisabled(false)
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					// Reopen remote menu and click Checkout.
					.fire(
						Locator.attr("data-remote-branch", "origin/feat/remote"),
						"contextmenu",
						{ x: 40, y: 80 },
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", {
							name: "Checkout origin/feat/remote",
						}),
					)
					.expectExact(
						CheckoutBranch.make({
							repositoryId: "repo-checkout",
							target: {
								kind: "remote",
								remote: "origin",
								branch: "feat/remote",
							},
						}),
					)
					.resolve(
						CheckoutBranch,
						GraphViewMessage.SucceededCheckoutBranch({
							target: {
								kind: "remote",
								remote: "origin",
								branch: "feat/remote",
							},
							result: {
								branch: "feat/remote",
								createdTracking: "origin/feat/remote",
								hookError: null,
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-checkout",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					// Operation running in this tab disables checkout menu items and ignores double-click (AC-071).
					.shared(OperationStateKey, {
						runningByRepository: {
							"repo-checkout": "checkout feat/slow",
						},
					})
					.fire(Locator.attr("data-branch-name", "feat/local"), "dblclick", {
						x: 10,
						y: 10,
					})
					.expectNone()
					.fire(
						Locator.attr("data-remote-branch", "origin/feat/remote"),
						"dblclick",
						{ x: 10, y: 10 },
					)
					.expectNone()
					.fire(Locator.attr("data-branch-name", "feat/local"), "contextmenu", {
						x: 40,
						y: 60,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(HtmlLocator.role("menuitem", { name: "Checkout feat/local" }))
					.toBeDisabled(true)
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					// Clearing busy restores interactions; overflow branch pills stay open through click+click and check out on dblclick.
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.click(HtmlLocator.role("button", { name: "1 more refs" }))
					.expect(Locator.className("ref-overflow-open"))
					.toExist()
					.click(Locator.attr("data-branch-name", "feat/overflow-local"))
					.expectIgnored()
					.expect(Locator.className("ref-overflow-open"))
					.toExist()
					.click(Locator.attr("data-branch-name", "feat/overflow-local"))
					.expectIgnored()
					.expect(Locator.className("ref-overflow-open"))
					.toExist()
					.fire(
						Locator.attr("data-branch-name", "feat/overflow-local"),
						"dblclick",
						{ x: 10, y: 10 },
					)
					.expectExact(
						CheckoutBranch.make({
							repositoryId: "repo-checkout",
							target: { kind: "local", branch: "feat/overflow-local" },
						}),
					)
					.resolve(
						CheckoutBranch,
						GraphViewMessage.SucceededCheckoutBranch({
							target: { kind: "local", branch: "feat/overflow-local" },
							result: {
								branch: "feat/overflow-local",
								createdTracking: null,
								hookError: null,
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-checkout",
							pageCount: 1,
							generation: 4,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 4,
						}),
					)
					// Remote pill whose local branch already exists disables Checkout; valid UTF-8 U+FFFD remote stays enabled.
					.click(HtmlLocator.role("button", { name: "2 more refs" }))
					.expect(Locator.attr("data-remote-branch", "origin/feat/local"))
					.toHaveAttribute("data-checkout-disabled", "true")
					.fire(
						Locator.attr("data-remote-branch", "origin/feat/local"),
						"contextmenu",
						{ x: 40, y: 90 },
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(
						HtmlLocator.role("menuitem", {
							name: "Checkout origin/feat/local",
						}),
					)
					.toBeDisabled(true)
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.fire(
						Locator.attr("data-remote-branch", "origin/literal-\uFFFD"),
						"contextmenu",
						{ x: 40, y: 90 },
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(
						HtmlLocator.role("menuitem", {
							name: "Checkout origin/literal-\uFFFD",
						}),
					)
					.toBeDisabled(false);
			}),
	);

	it.effect(
		"offers Stash and switch when checkout is blocked, handles switch failure after stash without retrying, and surfaces command errors (AC-033, AC-096, AC-093)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(2, 0);
				const snapshot: GraphSnapshot = {
					...makeSnapshot(commits),
					refs: {
						head: {
							kind: "branch",
							name: "main",
							refName: "refs/heads/main",
							commit: commits[0]!.hash,
							isLossyName: false,
						},
						localBranches: [
							{
								name: "main",
								refName: "refs/heads/main",
								target: commits[0]!.hash,
								upstream: null,
								isLossyName: false,
							},
							{
								name: "feat/blocked",
								refName: "refs/heads/feat/blocked",
								target: commits[1]!.hash,
								upstream: null,
								isLossyName: false,
							},
						],
						remoteBranches: [],
						tags: [],
					},
				};
				const blockedError: CommandError = {
					message: "error: Your local changes to file.txt would be overwritten",
					output:
						"error: Your local changes to the following files would be overwritten by checkout:\n\tfile.txt",
					command: "git switch --no-guess feat/blocked",
					exitCode: 1,
					failureClass: { kind: "CheckoutBlockedByLocalChanges" },
				};
				const postStashError: CommandError = {
					message: "fatal: 'feat/blocked' is already used by worktree",
					output: "fatal: 'feat/blocked' is already used by worktree",
					command: "git switch --no-guess feat/blocked",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const createdStash: StashEntry = {
					hash: "abcdef1234567890abcdef1234567890abcdef12",
					baseCommit: commits[0]!.hash,
					message: "Before switching to feat/blocked",
					timestamp: 1_733_600_200,
					selector: "refs/stash@{0}",
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-blocked",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-blocked",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					// 1. Double-clicking feat/blocked fails with CheckoutBlockedByLocalChanges -> opens CheckoutBlockedDialog without stashing.
					.fire(Locator.attr("data-branch-name", "feat/blocked"), "dblclick", {
						x: 10,
						y: 10,
					})
					.expectExact(
						CheckoutBranch.make({
							repositoryId: "repo-blocked",
							target: { kind: "local", branch: "feat/blocked" },
						}),
					)
					.resolve(
						CheckoutBranch,
						GraphViewMessage.FailedCheckoutBranch({
							target: { kind: "local", branch: "feat/blocked" },
							error: blockedError,
						}),
					)
					.expectNone()
					// 2. Confirming Stash and switch runs StashAndSwitch; switch failure after stash reloads graph and states stash is preserved (AC-096).
					.childEmit(
						CheckoutBlockedDialog,
						"branch-dialog-1",
						CheckoutBlockedDialogEvents.ConfirmedStashAndSwitch({
							target: { kind: "local", branch: "feat/blocked" },
						}),
					)
					.expectExact(
						StashAndSwitch.make({
							repositoryId: "repo-blocked",
							target: { kind: "local", branch: "feat/blocked" },
						}),
					)
					.resolve(
						StashAndSwitch,
						GraphViewMessage.SucceededStashAndSwitch({
							target: { kind: "local", branch: "feat/blocked" },
							result: {
								kind: "switchFailedAfterStash",
								branch: "feat/blocked",
								stash: createdStash,
								error: postStashError,
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-blocked",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: { ...snapshot, stashes: [createdStash] },
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/saved in the new stash/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/already used by worktree/u)
					.expect(HtmlLocator.role("button", { name: "Retry" }))
					.toBeAbsent()
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent()
					// 3. Direct non-blocked failure (Other / IndexLocked) surfaces command error with no Retry button (AC-093).
					.fire(Locator.attr("data-branch-name", "feat/blocked"), "dblclick", {
						x: 10,
						y: 10,
					})
					.expectExact(
						CheckoutBranch.make({
							repositoryId: "repo-blocked",
							target: { kind: "local", branch: "feat/blocked" },
						}),
					)
					.resolve(
						CheckoutBranch,
						GraphViewMessage.FailedCheckoutBranch({
							target: { kind: "local", branch: "feat/blocked" },
							error: {
								message: "Another git process is running",
								output: "fatal: Unable to create index.lock",
								command: "git switch --no-guess feat/blocked",
								exitCode: 128,
								failureClass: {
									kind: "IndexLocked",
									lockPath: ".git/index.lock",
								},
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-blocked",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: { ...snapshot, stashes: [createdStash] },
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Another git process is running/u)
					.expect(HtmlLocator.role("button", { name: "Retry" }))
					.toBeAbsent()
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					// 4. Stash-and-switch succeeding with a failing post-checkout hook reloads graph and reports hook error + stash note.
					.fire(Locator.attr("data-branch-name", "feat/blocked"), "dblclick", {
						x: 10,
						y: 10,
					})
					.expectExact(
						CheckoutBranch.make({
							repositoryId: "repo-blocked",
							target: { kind: "local", branch: "feat/blocked" },
						}),
					)
					.resolve(
						CheckoutBranch,
						GraphViewMessage.FailedCheckoutBranch({
							target: { kind: "local", branch: "feat/blocked" },
							error: blockedError,
						}),
					)
					.childEmit(
						CheckoutBlockedDialog,
						"branch-dialog-2",
						CheckoutBlockedDialogEvents.ConfirmedStashAndSwitch({
							target: { kind: "local", branch: "feat/blocked" },
						}),
					)
					.expectExact(
						StashAndSwitch.make({
							repositoryId: "repo-blocked",
							target: { kind: "local", branch: "feat/blocked" },
						}),
					)
					.resolve(
						StashAndSwitch,
						GraphViewMessage.SucceededStashAndSwitch({
							target: { kind: "local", branch: "feat/blocked" },
							result: {
								kind: "switched",
								branch: "feat/blocked",
								createdTracking: null,
								stash: createdStash,
								hookError: {
									message: "post-checkout hook exited 1",
									output: "hook boom",
									command:
										"git switch --no-guess --no-overwrite-ignore feat/blocked",
									exitCode: 1,
									failureClass: { kind: "Other" },
								},
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-blocked",
							pageCount: 1,
							generation: 4,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: { ...snapshot, stashes: [createdStash] },
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 4,
						}),
					)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Post-checkout hook failed/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Switched to feat\/blocked/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/hook boom/u);
			}),
	);

	it.effect(
		"renders open, draft, merged, and closed PR badges on primary and overflow labels, opens PR URL on click, and handles open failures (AC-047, AC-048)",
		() =>
			Effect.gen(function* () {
				const base = makeCommit(3, []);
				const c1 = makeCommit(1, [base.hash], { subject: "Merged branch tip" });
				const c0 = makeCommit(0, [base.hash], {
					subject: "Open + overflow tip",
				});
				const worktree = {
					path: "/repos/wt-merged",
					name: "wt-merged",
					head: c1.hash,
					branch: "feat/merged",
					branchRef: "refs/heads/feat/merged",
					isDetached: false,
					isBare: false,
					isLocked: false,
					lockReason: null,
					isMissing: false,
					missingReason: null,
					isCurrent: false,
				};
				const snapshot: GraphSnapshot = {
					history: {
						commits: [c0, c1, base],
						hasMore: false,
						nextOffset: null,
						offset: 0,
						pageSize: 5000,
					},
					stashes: [],
					worktrees: [
						worktree,
						{
							...worktree,
							name: "wt-draft",
							path: "/repos/wt-draft",
							head: c0.hash,
							branch: "feat/draft",
							branchRef: "refs/heads/feat/draft",
						},
					],
					refs: {
						head: {
							kind: "branch",
							name: "feat/open",
							refName: "refs/heads/feat/open",
							commit: c0.hash,
							isLossyName: false,
						},
						localBranches: [
							{
								name: "feat/open",
								refName: "refs/heads/feat/open",
								target: c0.hash,
								upstream: null,
								isLossyName: false,
							},
							{
								name: "feat/draft",
								refName: "refs/heads/feat/draft",
								target: c0.hash,
								upstream: null,
								isLossyName: false,
							},
							{
								name: "feat/merged",
								refName: "refs/heads/feat/merged",
								target: c1.hash,
								upstream: null,
								isLossyName: false,
							},
						],
						remoteBranches: [
							{
								name: "origin/feat/closed",
								refName: "refs/remotes/origin/feat/closed",
								remote: "origin",
								branch: "feat/closed",
								target: base.hash,
								isDefault: false,
								isLossyName: false,
							},
						],
						tags: [],
					},
				};

				const openErr: CommandError = {
					message: "Refused to open URL outside https://github.com/*",
					output: "",
					command: null,
					exitCode: null,
					failureClass: { kind: "Other" },
				};

				const withoutParadev = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-pr",
					repositoryName: "canopy",
					paradevAvailable: false,
				});
				withoutParadev
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({ repositoryId: "repo-pr", generation: 1 }),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 400)
					.expect(HtmlLocator.role("button", { name: /Open in Paradev/u }))
					.toBeAbsent()
					.fire(Locator.attr("data-branch-name", "feat/merged"), "dblclick", {})
					.emitted(
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-pr",
							worktree: {
								destination: "canopy",
								name: worktree.name,
								path: worktree.path,
								isMissing: false,
								missingReason: null,
							},
						}),
					);

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					paradevAvailable: true,
					repositoryId: "repo-pr",
					repositoryName: "canopy",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, {
						byRepository: {
							"repo-pr": {
								result: {
									status: "ready",
									avatarsByEmail: {},
									remoteName: "origin",
									owner: "g-bastianelli",
									repo: "canopy",
									byBranch: {
										"feat/open": {
											number: 101,
											state: "open",
											headRefOid: c0.hash,
											updatedAt: "2026-12-10T10:00:00Z",
											url: "https://github.com/g-bastianelli/canopy/pull/101",
										},
									},
									badgesByRef: {
										"refs/heads/feat/open": {
											number: 101,
											state: "open",
											headRefOid: c0.hash,
											updatedAt: "2026-12-10T10:00:00Z",
											url: "https://github.com/g-bastianelli/canopy/pull/101",
											evaluatedTip: c0.hash,
											canOfferCleanup: false,
										},
										"refs/heads/feat/draft": {
											number: 102,
											state: "draft",
											headRefOid: c0.hash,
											updatedAt: "2026-12-10T10:00:00Z",
											url: "https://github.com/g-bastianelli/canopy/pull/102",
											evaluatedTip: c0.hash,
											canOfferCleanup: false,
										},
										"refs/heads/feat/merged": {
											number: 103,
											state: "merged",
											headRefOid: c1.hash,
											updatedAt: "2026-12-10T10:00:00Z",
											url: "https://github.com/g-bastianelli/canopy/pull/103",
											evaluatedTip: c1.hash,
											canOfferCleanup: true,
										},
										"refs/remotes/origin/feat/closed": {
											number: 104,
											state: "closed",
											headRefOid: base.hash,
											updatedAt: "2026-12-10T10:00:00Z",
											url: "https://github.com/g-bastianelli/canopy/pull/104",
											evaluatedTip: base.hash,
											canOfferCleanup: false,
										},
									},
								},
								requestedRevision: 1,
								appliedRevision: 1,
							},
						},
					})
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-pr",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 400)
					.expect(HtmlLocator.role("button", { name: /Open in Paradev/u }))
					.toHaveCount(2)
					.expect(
						Locator.inside(
							HtmlLocator.role("group", { name: "Additional refs" }),
							HtmlLocator.role("button", {
								name: /Open in Paradev.*wt-draft/u,
							}),
						),
					)
					.toExist()
					.expect(Locator.attr("data-pr-number", "101"))
					.toHaveText("#101")
					.expect(Locator.attr("data-pr-number", "102"))
					.toHaveText("#102")
					.expect(Locator.attr("data-pr-number", "103"))
					.toHaveText("#103")
					.expect(Locator.attr("data-pr-number", "104"))
					.toHaveText("#104")
					.expect(Locator.attr("data-branch-name", "feat/merged"))
					.toHaveAttribute("data-pr-merged", "true");
				const mergedActions = scene.all(
					Locator.inside(
						Locator.attr("data-commit-hash", c1.hash),
						HtmlLocator.role("button", { name: /^(Delete |Open in Paradev)/u }),
					),
				);
				expect(
					mergedActions.map((action) => action.attrs?.["aria-label"]),
				).toEqual([
					"Delete feat/merged",
					expect.stringMatching(/Open in Paradev.*wt-merged/u),
				]);
				scene
					.expect(Locator.attr("data-worktree-name", "wt-merged"))
					.toHaveText("")
					.click(
						HtmlLocator.role("button", { name: /Open.*Paradev.*wt-merged/u }),
					)
					.emitted(
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-pr",
							worktree: {
								destination: "paradev",
								name: worktree.name,
								path: worktree.path,
								isMissing: false,
								missingReason: null,
							},
						}),
					)
					.fire(Locator.attr("data-branch-name", "feat/merged"), "dblclick", {})
					.emitted(
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-pr",
							worktree: {
								destination: "canopy",
								name: worktree.name,
								path: worktree.path,
								isMissing: false,
								missingReason: null,
							},
						}),
					)
					// Keyboard users reach the same switch from the branch menu, in place of a checkout git refuses.
					.keydown(Locator.attr("data-branch-name", "feat/merged"), "F10", {
						shift: true,
					})
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(HtmlLocator.role("menuitem", { name: /^Checkout/u }))
					.toBeAbsent()
					.click(
						HtmlLocator.role("menuitem", { name: "Open worktree wt-merged" }),
					)
					.emitted(
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-pr",
							worktree: {
								destination: "canopy",
								name: worktree.name,
								path: worktree.path,
								isMissing: false,
								missingReason: null,
							},
						}),
					)
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(HtmlLocator.role("menu"))
					.toBeAbsent()
					// Clicking badge opens PR URL without selecting the row if handled cleanly, and surfaces failure banner on error.
					.click(Locator.attr("data-pr-number", "101"))
					.expectExact(OpenPullRequestUrl)
					.resolve(OpenPullRequestUrl, undefined)
					.expectNone()
					.click(Locator.attr("data-pr-number", "102"))
					.expectExact(OpenPullRequestUrl)
					.fail(OpenPullRequestUrl, openErr)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Open pull request failed/u)
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"offers merged-branch Delete <branch> reusing I-016 delete flow, hides badges when gh unavailable, hides stale merged badges on tip move, and preserves selection/scroll on PR refresh (AC-049, AC-050, AC-076, AC-039)",
		() =>
			Effect.gen(function* () {
				const base = makeCommit(3, []);
				const mergedTip = makeCommit(1, [base.hash], { subject: "PR tip" });
				const movedTip = makeCommit(0, [mergedTip.hash], {
					subject: "Post-merge commit",
				});
				const snapshot: GraphSnapshot = {
					history: {
						commits: [mergedTip, base],
						hasMore: false,
						nextOffset: null,
						offset: 0,
						pageSize: 5000,
					},
					stashes: [],
					worktrees: [],
					refs: {
						head: {
							kind: "branch",
							name: "main",
							refName: "refs/heads/main",
							commit: base.hash,
							isLossyName: false,
						},
						localBranches: [
							{
								name: "main",
								refName: "refs/heads/main",
								target: base.hash,
								upstream: null,
								isLossyName: false,
							},
							{
								name: "feat/cleanup",
								refName: "refs/heads/feat/cleanup",
								target: mergedTip.hash,
								upstream: null,
								isLossyName: false,
							},
						],
						remoteBranches: [],
						tags: [],
					},
				};

				const initialPrState = {
					byRepository: {
						"repo-cleanup": {
							result: {
								status: "ready" as const,
								avatarsByEmail: {},
								remoteName: "origin",
								owner: "g-bastianelli",
								repo: "canopy",
								byBranch: {},
								badgesByRef: {
									"refs/heads/feat/cleanup": {
										number: 205,
										state: "merged" as const,
										headRefOid: mergedTip.hash,
										updatedAt: "2026-12-10T10:00:00Z",
										url: "https://github.com/g-bastianelli/canopy/pull/205",
										evaluatedTip: mergedTip.hash,
										canOfferCleanup: true,
									},
								},
							},
							requestedRevision: 1,
							appliedRevision: 1,
						},
					},
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-cleanup",
					repositoryName: "canopy",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, initialPrState)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-cleanup",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 400)
					// Select base row and scroll, then update PR state (AC-039): selection & scroll stay intact.
					.click(Locator.attr("data-commit-hash", base.hash))
					.fire(HtmlLocator.role("presentation"), "scroll", { top: 30 })
					.shared(PullRequestStateKey, {
						byRepository: {
							"repo-cleanup": {
								result: {
									...initialPrState.byRepository["repo-cleanup"].result,
									badgesByRef: {
										...initialPrState.byRepository["repo-cleanup"].result
											.badgesByRef,
										"refs/heads/main": {
											number: 206,
											state: "open",
											headRefOid: base.hash,
											updatedAt: "2026-12-10T12:00:00Z",
											url: "https://github.com/g-bastianelli/canopy/pull/206",
											evaluatedTip: base.hash,
											canOfferCleanup: false,
										},
									},
								},
								requestedRevision: 2,
								appliedRevision: 2,
							},
						},
					})
					.expect(Locator.attr("data-commit-hash", base.hash))
					.toHaveAttribute("aria-selected", "true")
					.expect(Locator.attr("data-pr-number", "206"))
					.toExist();

				// Cleanup button disabled while operation runs (AC-071), enabled when idle, and opens DeleteBranchDialog (AC-050).
				const cleanupBtn = Locator.attr(
					"data-pr-cleanup-branch",
					"feat/cleanup",
				);
				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-cleanup": "fetch" },
					})
					.expect(cleanupBtn)
					.toBeDisabled()
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(cleanupBtn)
					.toBeDisabled(false)
					.click(cleanupBtn)
					.expectNone()
					.childEmit(
						DeleteBranchDialog,
						"branch-dialog-1",
						DeleteBranchDialogEvents.Confirmed({
							branchName: "feat/cleanup",
							expectedTipHash: mergedTip.hash,
							expectedUnreachableCommitCount: 0,
						}),
					)
					.expectExact(
						DeleteLocalBranch.make({
							repositoryId: "repo-cleanup",
							branchName: "feat/cleanup",
							expectedTipHash: mergedTip.hash,
							expectedUnreachableCommitCount: 0,
						}),
					)
					.resolve(
						DeleteLocalBranch,
						GraphViewMessage.SucceededDeleteBranch({
							result: {
								kind: "deleted",
								branch: "feat/cleanup",
								configCleanupError: null,
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-cleanup",
							pageCount: 1,
							generation: 2,
						}),
					);

				// Reload where feat/cleanup gained a commit beyond mergedTip (AC-076) -> stale badge & cleanup hidden.
				const movedSnapshot: GraphSnapshot = {
					...snapshot,
					history: {
						commits: [movedTip, mergedTip, base],
						hasMore: false,
						nextOffset: null,
						offset: 0,
						pageSize: 5000,
					},
					refs: {
						...snapshot.refs,
						localBranches: [
							snapshot.refs.localBranches[0]!,
							{
								name: "feat/cleanup",
								refName: "refs/heads/feat/cleanup",
								target: movedTip.hash,
								upstream: null,
								isLossyName: false,
							},
						],
					},
				};
				scene
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: movedSnapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(Locator.attr("data-pr-number", "205"))
					.toBeAbsent()
					.expect(cleanupBtn)
					.toBeAbsent()
					.expect(Locator.attr("data-pr-number", "206"))
					.toExist()
					// When gh becomes unavailable (AC-049), all PR badges disappear while branch menu keeps working.
					.shared(PullRequestStateKey, {
						byRepository: {
							"repo-cleanup": {
								result: {
									status: "unavailable",
									reason: "ghMissing",
									message: "GitHub CLI (gh) is not installed.",
									fixCommand: "brew install gh && gh auth login",
									details: null,
								},
								requestedRevision: 3,
								appliedRevision: 3,
							},
						},
					})
					.expect(Locator.attr("data-pr-number", "206"))
					.toBeAbsent()
					.expect(Locator.attr("data-branch-name", "main"))
					.toExist();
			}),
	);

	it.effect(
		"deletes remote branches from shared and remote-only labels, refuses default branches, gates while busy, and surfaces errors without fetch or retry (AC-104, AC-105, AC-106, AC-071, AC-093)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3, 0);
				const mainCommit = commits[0]!;
				const sharedCommit = commits[1]!;
				const remoteOnlyCommit = commits[2]!;
				const initialSnapshot: GraphSnapshot = {
					...makeSnapshot(commits),
					refs: {
						head: {
							kind: "branch",
							name: "main",
							refName: "refs/heads/main",
							commit: mainCommit.hash,
							isLossyName: false,
						},
						localBranches: [
							{
								name: "main",
								refName: "refs/heads/main",
								target: mainCommit.hash,
								upstream: {
									refName: "refs/remotes/origin/main",
									shortName: "origin/main",
									remoteName: "origin",
									remoteRef: "refs/heads/main",
								},
								isLossyName: false,
							},
							{
								name: "feat/shared",
								refName: "refs/heads/feat/shared",
								target: sharedCommit.hash,
								upstream: {
									refName: "refs/remotes/origin/feat/shared",
									shortName: "origin/feat/shared",
									remoteName: "origin",
									remoteRef: "refs/heads/feat/shared",
								},
								isLossyName: false,
							},
						],
						remoteBranches: [
							{
								name: "origin/main",
								refName: "refs/remotes/origin/main",
								remote: "origin",
								branch: "main",
								target: mainCommit.hash,
								isDefault: true,
								isLossyName: false,
							},
							{
								name: "origin/feat/shared",
								refName: "refs/remotes/origin/feat/shared",
								remote: "origin",
								branch: "feat/shared",
								target: sharedCommit.hash,
								isDefault: false,
								isLossyName: false,
							},
							{
								name: "origin/feat/remote",
								refName: "refs/remotes/origin/feat/remote",
								remote: "origin",
								branch: "feat/remote",
								target: remoteOnlyCommit.hash,
								isDefault: false,
								isLossyName: false,
							},
							{
								name: "upstream/main",
								refName: "refs/remotes/upstream/main",
								remote: "upstream",
								branch: "main",
								target: remoteOnlyCommit.hash,
								isDefault: true,
								isLossyName: false,
							},
						],
						tags: [],
					},
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-remote-del",
					repositoryName: "canopy",
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-remote-del",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: initialSnapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					// 1. Default branch `origin/main` shared with `main` is not offered for deletion and states why (AC-106).
					.fire(Locator.attr("data-branch-name", "main"), "contextmenu", {
						x: 40,
						y: 40,
					})
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(HtmlLocator.role("menuitem", { name: "Delete main" }))
					.toExist()
					.expect(HtmlLocator.role("menuitem", { name: "Delete origin/main" }))
					.toBeAbsent()
					.expect(
						Locator.attr(
							"data-branch-action",
							"delete-remote-branch-refused-default",
						),
					)
					.toHaveText(
						"origin/main is the default branch of origin and cannot be deleted.",
					)
					// 2. Shared label `feat/shared` offers both `Delete feat/shared` and `Delete origin/feat/shared`;
					//    busy operation in this tab disables remote delete (AC-071).
					.fire(
						Locator.attr("data-branch-name", "feat/shared"),
						"contextmenu",
						{ x: 40, y: 70 },
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(HtmlLocator.role("menuitem", { name: "Delete feat/shared" }))
					.toBeDisabled(false)
					.expect(
						HtmlLocator.role("menuitem", {
							name: "Delete origin/feat/shared",
						}),
					)
					.toBeDisabled(false)
					.shared(OperationStateKey, {
						runningByRepository: { "repo-remote-del": "commit" },
					})
					.expect(
						HtmlLocator.role("menuitem", {
							name: "Delete origin/feat/shared",
						}),
					)
					.toBeDisabled(true)
					.shared(OperationStateKey, {
						runningByRepository: { "repo-other": "commit" },
					})
					.expect(
						HtmlLocator.role("menuitem", {
							name: "Delete origin/feat/shared",
						}),
					)
					.toBeDisabled(false)
					.shared(OperationStateKey, { runningByRepository: {} })
					// Keyboard navigation reaches Delete origin/feat/shared from Delete feat/shared.
					.keydown(
						HtmlLocator.role("menuitem", { name: "Delete feat/shared" }),
						"ArrowDown",
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.keydown(
						HtmlLocator.role("menuitem", {
							name: "Delete origin/feat/shared",
						}),
						"ArrowUp",
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					// 3. Confirming `Delete origin/feat/shared` deletes the remote branch and removes the remote mark on reload while keeping local `feat/shared` (AC-105).
					.click(
						HtmlLocator.role("menuitem", {
							name: "Delete origin/feat/shared",
						}),
					)
					.expectNone()
					.childEmit(
						DeleteRemoteBranchDialog,
						"branch-dialog-1",
						DeleteRemoteBranchDialogEvents.Confirmed({
							remote: "origin",
							branch: "feat/shared",
							expectedRemoteBranch: "feat/shared",
							expectedTipHash: sharedCommit.hash,
							expectedUnreachableCommitCount: 0,
						}),
					)
					.expectExact(
						DeleteRemoteBranch.make({
							repositoryId: "repo-remote-del",
							remote: "origin",
							branch: "feat/shared",
							expectedRemoteBranch: "feat/shared",
							expectedTipHash: sharedCommit.hash,
							expectedUnreachableCommitCount: 0,
						}),
					)
					.resolve(
						DeleteRemoteBranch,
						GraphViewMessage.SucceededDeleteRemoteBranch({
							result: {
								kind: "deleted",
								remote: "origin",
								branch: "feat/shared",
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-remote-del",
							pageCount: 1,
							generation: 2,
						}),
					);

				const afterSharedDeleteSnapshot: GraphSnapshot = {
					...initialSnapshot,
					refs: {
						...initialSnapshot.refs,
						remoteBranches: initialSnapshot.refs.remoteBranches.filter(
							(rb) => rb.refName !== "refs/remotes/origin/feat/shared",
						),
					},
				};
				scene
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: afterSharedDeleteSnapshot,
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(Locator.attr("data-branch-name", "feat/shared"))
					.toExist()
					.expect(
						Locator.and(
							Locator.attr("data-branch-name", "feat/shared"),
							Locator.attr("data-has-remote", "true"),
						),
					)
					.toBeAbsent()
					// 4. Remote-only branch menu: failure surfaces git output + command without fetch/Pull/Force push/retry (AC-093);
					//    stale confirmation reopens dialog; confirmed delete removes remote-only label.
					.fire(
						Locator.attr("data-remote-branch", "origin/feat/remote"),
						"contextmenu",
						{ x: 40, y: 100 },
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", {
							name: "Delete origin/feat/remote",
						}),
					)
					.expectNone()
					.childEmit(
						DeleteRemoteBranchDialog,
						"branch-dialog-2",
						DeleteRemoteBranchDialogEvents.Confirmed({
							remote: "origin",
							branch: "feat/remote",
							expectedRemoteBranch: "feat/remote",
							expectedTipHash: remoteOnlyCommit.hash,
							expectedUnreachableCommitCount: 1,
						}),
					)
					.expectExact(
						DeleteRemoteBranch.make({
							repositoryId: "repo-remote-del",
							remote: "origin",
							branch: "feat/remote",
							expectedRemoteBranch: "feat/remote",
							expectedTipHash: remoteOnlyCommit.hash,
							expectedUnreachableCommitCount: 1,
						}),
					)
					.resolve(
						DeleteRemoteBranch,
						GraphViewMessage.FailedDeleteRemoteBranch({
							error: {
								message: "remote: deletion refused",
								output: "remote: deletion refused by hook",
								command: "git push --delete -- origin refs/heads/feat/remote",
								exitCode: 1,
								failureClass: { kind: "Other" },
							},
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/remote: deletion refused by hook/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/git push --delete -- origin refs\/heads\/feat\/remote/u)
					.expect(HtmlLocator.role("button", { name: "Pull" }))
					.toBeAbsent()
					.expect(HtmlLocator.role("button", { name: "Force push with lease" }))
					.toBeAbsent()
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();

				// ConfirmationChanged reopens DeleteRemoteBranchDialog; subsequent confirm removes remote-only label.
				scene
					.fire(
						Locator.attr("data-remote-branch", "origin/feat/remote"),
						"contextmenu",
						{ x: 40, y: 100 },
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(
						HtmlLocator.role("menuitem", {
							name: "Delete origin/feat/remote",
						}),
					)
					.expectNone()
					.childEmit(
						DeleteRemoteBranchDialog,
						"branch-dialog-3",
						DeleteRemoteBranchDialogEvents.Confirmed({
							remote: "origin",
							branch: "feat/remote",
							expectedRemoteBranch: "feat/remote",
							expectedTipHash: remoteOnlyCommit.hash,
							expectedUnreachableCommitCount: 1,
						}),
					)
					.expectExact(DeleteRemoteBranch)
					.resolve(
						DeleteRemoteBranch,
						GraphViewMessage.SucceededDeleteRemoteBranch({
							result: {
								kind: "confirmationChanged",
								remote: "origin",
								branch: "feat/remote",
								remoteBranch: "feat/remote",
								tipHash: remoteOnlyCommit.hash,
								unreachableCommitCount: 2,
							},
						}),
					)
					.expectNone()
					.childEmit(
						DeleteRemoteBranchDialog,
						"branch-dialog-4",
						DeleteRemoteBranchDialogEvents.Confirmed({
							remote: "origin",
							branch: "feat/remote",
							expectedRemoteBranch: "feat/remote",
							expectedTipHash: remoteOnlyCommit.hash,
							expectedUnreachableCommitCount: 2,
						}),
					)
					.expectExact(
						DeleteRemoteBranch.make({
							repositoryId: "repo-remote-del",
							remote: "origin",
							branch: "feat/remote",
							expectedRemoteBranch: "feat/remote",
							expectedTipHash: remoteOnlyCommit.hash,
							expectedUnreachableCommitCount: 2,
						}),
					)
					.resolve(
						DeleteRemoteBranch,
						GraphViewMessage.SucceededDeleteRemoteBranch({
							result: {
								kind: "deleted",
								remote: "origin",
								branch: "feat/remote",
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-remote-del",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: {
								...afterSharedDeleteSnapshot,
								refs: {
									...afterSharedDeleteSnapshot.refs,
									remoteBranches:
										afterSharedDeleteSnapshot.refs.remoteBranches.filter(
											(rb) => rb.refName !== "refs/remotes/origin/feat/remote",
										),
								},
							},
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expect(Locator.attr("data-remote-branch", "origin/feat/remote"))
					.toBeAbsent()
					// 5. Remote-only default branch (`upstream/main` now primary) refuses deletion in menu (AC-106).
					.fire(
						Locator.attr("data-remote-branch", "upstream/main"),
						"contextmenu",
						{ x: 40, y: 120 },
					)
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(
						HtmlLocator.role("menuitem", { name: "Delete upstream/main" }),
					)
					.toBeAbsent()
					.expect(
						Locator.attr(
							"data-branch-action",
							"delete-remote-branch-refused-default",
						),
					)
					.toHaveText(
						"upstream/main is the default branch of upstream and cannot be deleted.",
					)
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true });

				// 6. Backend refusedDefaultBranch reopens DeleteRemoteBranchDialog with refusal state (AC-106).
				const story = yield* Story.make(GraphViewNoDeps, {
					repositoryId: "repo-remote-story",
					repositoryName: "canopy",
				});
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadGraphSnapshot)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: initialSnapshot,
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.send(
						GraphViewMessage.ConfirmedDeleteRemoteBranch({
							remote: "upstream",
							branch: "main",
							expectedRemoteBranch: "main",
							expectedTipHash: remoteOnlyCommit.hash,
							expectedUnreachableCommitCount: 0,
						}),
					)
					.expectExact(
						DeleteRemoteBranch.make({
							repositoryId: "repo-remote-story",
							remote: "upstream",
							branch: "main",
							expectedRemoteBranch: "main",
							expectedTipHash: remoteOnlyCommit.hash,
							expectedUnreachableCommitCount: 0,
						}),
					)
					.resolve(
						DeleteRemoteBranch,
						GraphViewMessage.SucceededDeleteRemoteBranch({
							result: {
								kind: "refusedDefaultBranch",
								remote: "upstream",
								branch: "main",
							},
						}),
					)
					.expectNone();

				expect(story.model.branchDialog).toEqual({
					_tag: "DeleteRemoteBranch",
					remote: "upstream",
					branch: "main",
					initialPlan: {
						kind: "refusedDefaultBranch",
						remote: "upstream",
						branch: "main",
					},
					confirmationChanged: false,
				});
			}),
	);

	it.effect(
		"shows operation banner for merge, continues to completion, and handles second conflict stop (AC-062, AC-078, AC-079)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3);
				const conflictA = makeTestWorkingCopyEntry(
					"src/a.ts",
					"unstaged",
					"conflicted",
				);
				const resolvedA = makeTestWorkingCopyEntry(
					"src/a.ts",
					"staged",
					"modified",
				);
				const conflictB = makeTestWorkingCopyEntry(
					"src/b.ts",
					"unstaged",
					"conflicted",
				);
				const keyB = workingCopyEntryKey(conflictB);

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-op-continue",
					repositoryName: "canopy",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-op-continue",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: {
								entries: [conflictA],
								changedFileCount: 1,
								operation: "rebase",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(HtmlLocator.role("region", { name: "Rebase in progress" }))
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Continue" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: "Abort" }))
					.toBeDisabled(false);

				const keyA = workingCopyEntryKey(conflictA);

				// Open conflict view and resolve the first file -> enables Continue in the banner.
				scene
					.click(HtmlLocator.role("button", { name: "Resolve conflicts" }))
					.childEmit(
						ConflictView,
						`repo-op-continue:conflict:${keyA}`,
						ConflictViewEvents.ResolvedFile({
							path: "src/a.ts",
							remainingConflictCount: 0,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-op-continue",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [resolvedA],
								changedFileCount: 1,
								operation: "rebase",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 2,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(HtmlLocator.role("button", { name: "Continue" }))
					.toBeDisabled(false)
					.click(HtmlLocator.role("button", { name: "Continue" }))
					.expectExact(ContinueOperation)
					// Continue hits a second stop with new conflicts (AC-079) -> keeps banner and opens ConflictView.
					.resolve(ContinueOperation, {
						operation: "rebase",
						command: "git rebase --continue",
						outcome: {
							kind: "stoppedWithConflicts",
							operation: "rebase",
							conflictCount: 1,
						},
						notice: null,
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-op-continue",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [conflictB],
								changedFileCount: 1,
								operation: "rebase",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expect(HtmlLocator.role("region", { name: "Rebase in progress" }))
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Continue" }))
					.toBeDisabled();

				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-op-continue:conflict:${keyB}"`,
				);

				// Resolve second conflict -> Continue completes -> removes banner and closes conflict view (AC-078).
				const resolvedB = makeTestWorkingCopyEntry(
					"src/b.ts",
					"staged",
					"modified",
				);
				scene
					.childEmit(
						ConflictView,
						`repo-op-continue:conflict:${keyB}`,
						ConflictViewEvents.ResolvedFile({
							path: "src/b.ts",
							remainingConflictCount: 0,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-op-continue",
							pageCount: 1,
							generation: 4,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [resolvedB],
								changedFileCount: 1,
								operation: "rebase",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 4,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(HtmlLocator.role("button", { name: "Continue" }))
					.toBeDisabled(false)
					.click(HtmlLocator.role("button", { name: "Continue" }))
					.expectExact(ContinueOperation)
					.resolve(ContinueOperation, {
						operation: "rebase",
						command: "git rebase --continue",
						outcome: { kind: "completed" },
						notice: null,
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-op-continue",
							pageCount: 1,
							generation: 5,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 5,
						}),
					)
					.expect(HtmlLocator.role("region", { name: "Rebase in progress" }))
					.toBeAbsent();
				expect(JSON.stringify(scene.view)).not.toContain(
					"repo-op-continue:conflict:",
				);
			}),
	);

	it.effect(
		"offers Skip on empty cherry-pick resolution, confirms Abort, gates actions, and surfaces errors without retry (AC-092, AC-063, AC-071, AC-093)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3);
				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-op-skip-abort",
					repositoryName: "canopy",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-op-skip-abort",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: {
								entries: [],
								changedFileCount: 0,
								operation: "cherryPick",
								operationIdentity: "cherry-pick:1",
								canSkipOperation: true,
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(
						HtmlLocator.role("region", { name: "Cherry-pick in progress" }),
					)
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Skip" }))
					.toBeDisabled(false);

				// AC-071: operation gate disables Continue, Skip, and Abort while running.
				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-op-skip-abort": "continue merge" },
					})
					.expect(HtmlLocator.role("button", { name: "Continue" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: "Skip" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: "Abort" }))
					.toBeDisabled()
					.shared(OperationStateKey, { runningByRepository: {} });

				// AC-092 & AC-093: Skip asks for confirmation with operationIdentity, runs once, and surfaces error without retry.
				const skipError: CommandError = {
					message: "Another git process is running",
					output: "fatal: Unable to create index.lock",
					command: "git cherry-pick --skip",
					exitCode: 128,
					failureClass: {
						kind: "IndexLocked",
						lockPath: "/repo/.git/index.lock",
					},
				};
				scene.click(HtmlLocator.role("button", { name: "Skip" }));
				expect(JSON.stringify(scene.view)).toContain(
					'"key":"operation-dialog-1"',
				);
				scene
					.childEmit(
						SkipOperationDialog,
						"operation-dialog-1",
						SkipOperationDialogEvents.Closed(),
					)
					.expectNone();
				expect(JSON.stringify(scene.view)).not.toContain(
					'"key":"operation-dialog-1"',
				);

				scene.click(HtmlLocator.role("button", { name: "Skip" }));
				expect(JSON.stringify(scene.view)).toContain(
					'"key":"operation-dialog-2"',
				);
				scene
					.childEmit(
						SkipOperationDialog,
						"operation-dialog-2",
						SkipOperationDialogEvents.Confirmed({
							operation: "cherryPick",
							operationIdentity: "cherry-pick:1",
						}),
					)
					.expectExact(SkipOperation)
					.fail(SkipOperation, skipError)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-op-skip-abort",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [],
								changedFileCount: 0,
								operation: "cherryPick",
								operationIdentity: "cherry-pick:1",
								canSkipOperation: true,
							},
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(HtmlLocator.role("alert"))
					.toExist()
					.expect(Locator.text("Skip cherry-pick failed"))
					.toExist()
					.expect(Locator.text("git cherry-pick --skip"))
					.toExist()
					.expectNone()
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expect(Locator.text("Skip cherry-pick failed"))
					.toBeAbsent();

				// AC-063: Abort opens confirmation modal warning about lost conflict resolutions, then confirms with identity.
				scene.click(HtmlLocator.role("button", { name: "Abort" }));
				expect(JSON.stringify(scene.view)).toContain(
					'"key":"operation-dialog-3"',
				);
				scene
					.childEmit(
						AbortOperationDialog,
						"operation-dialog-3",
						AbortOperationDialogEvents.Closed(),
					)
					.expectNone();
				expect(JSON.stringify(scene.view)).not.toContain(
					'"key":"operation-dialog-3"',
				);

				scene.click(HtmlLocator.role("button", { name: "Abort" }));
				expect(JSON.stringify(scene.view)).toContain(
					'"key":"operation-dialog-4"',
				);
				scene
					.childEmit(
						AbortOperationDialog,
						"operation-dialog-4",
						AbortOperationDialogEvents.Confirmed({
							operation: "cherryPick",
							operationIdentity: "cherry-pick:1",
						}),
					)
					.expectExact(AbortOperation)
					.resolve(AbortOperation, {
						operation: "cherryPick",
						command: "git cherry-pick --abort",
						outcome: { kind: "completed" },
						notice: null,
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-op-skip-abort",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expect(
						HtmlLocator.role("region", { name: "Cherry-pick in progress" }),
					)
					.toBeAbsent();
			}),
	);

	it.effect(
		"opens conflict view and operation banner automatically when pull with rebase stops on conflicts (AC-087)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3);
				const conflict = makeTestWorkingCopyEntry(
					"src/pull.ts",
					"unstaged",
					"conflicted",
				);
				const conflictKey = workingCopyEntryKey(conflict);

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-pull-conflict",
					repositoryName: "canopy",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-pull-conflict",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.shared(OperationStateKey, {
						runningByRepository: {
							"repo-pull-conflict": "pull with rebase",
						},
					})
					.expectNone()
					.shared(OperationStateKey, {
						runningByRepository: {},
						completedRevisionByRepository: { "repo-pull-conflict": 1 },
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-pull-conflict",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [conflict],
								changedFileCount: 1,
								operation: "rebase",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(HtmlLocator.role("region", { name: "Rebase in progress" }))
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Continue" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: "Abort" }))
					.toBeDisabled(false);

				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-pull-conflict:conflict:${conflictKey}"`,
				);
			}),
	);

	it.effect(
		"closes stale Abort dialog when operationIdentity changes and avoids duplicate reload when OperationStateKey completes before action result",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3);
				const autostashConflict = makeTestWorkingCopyEntry(
					"src/stash.ts",
					"unstaged",
					"conflicted",
				);
				const autostashKey = workingCopyEntryKey(autostashConflict);

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-op-race",
					repositoryName: "canopy",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-op-race",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: {
								entries: [],
								changedFileCount: 0,
								operation: "rebase",
								operationIdentity: "rebase-merge:1:2:step-1",
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300);

				// Open Abort dialog, then reload arrives with a different operationIdentity -> dialog closes.
				scene.click(HtmlLocator.role("button", { name: "Abort" }));
				expect(JSON.stringify(scene.view)).toContain(
					'"key":"operation-dialog-1"',
				);
				scene
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-op-race",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-op-race",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [],
								changedFileCount: 0,
								operation: "rebase",
								operationIdentity: "rebase-merge:2:2:step-2",
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 2,
						}),
					);
				expect(JSON.stringify(scene.view)).not.toContain(
					'"key":"operation-dialog-1"',
				);

				// Continue completes via OperationStateKey FIRST -> single ReloadGraphPages, then autostash conflict notice renders.
				scene
					.click(HtmlLocator.role("button", { name: "Continue" }))
					.expectExact(ContinueOperation)
					.keepPending(ContinueOperation)
					.shared(OperationStateKey, {
						runningByRepository: {},
						completedRevisionByRepository: { "repo-op-race": 1 },
					})
					.expectExact(
						ContinueOperation,
						ReloadGraphPages.make({
							repositoryId: "repo-op-race",
							pageCount: 1,
							generation: 3,
						}),
					)
					.keepPending(ReloadGraphPages)
					.resolve(ContinueOperation, {
						operation: "rebase",
						command: "git rebase --continue",
						outcome: {
							kind: "stoppedWithConflicts",
							operation: "none",
							conflictCount: 1,
						},
						notice:
							"Applying autostash resulted in conflicts. Resolve conflicts before continuing.",
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-op-race",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [autostashConflict],
								changedFileCount: 1,
								operation: "none",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expectNone()
					.expect(Locator.text("Operation completed with conflicts"))
					.toExist()
					.expect(
						Locator.text(
							"Applying autostash resulted in conflicts. Resolve conflicts before continuing.",
						),
					)
					.toExist()
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expect(Locator.text("Operation completed with conflicts"))
					.toBeAbsent();

				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-op-race:conflict:${autostashKey}"`,
				);
			}),
	);

	it.effect(
		"auto-opens conflict view on watcher reload for new external operation conflicts without reopening after closing",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3);
				const conflictA = makeTestWorkingCopyEntry(
					"src/ext-a.ts",
					"unstaged",
					"conflicted",
				);
				const conflictB = makeTestWorkingCopyEntry(
					"src/ext-b.ts",
					"unstaged",
					"conflicted",
				);
				const keyA = workingCopyEntryKey(conflictA);
				const keyB = workingCopyEntryKey(conflictB);

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-ext-watcher",
					repositoryName: "canopy",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-ext-watcher",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-ext-watcher",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-ext-watcher",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [conflictA],
								changedFileCount: 1,
								operation: "rebase",
								operationIdentity: "rebase-merge:1:3:ext-1",
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 2,
						}),
					);
				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-ext-watcher:conflict:${keyA}"`,
				);

				// User closes ConflictView -> subsequent reload of same operation keeps it closed.
				scene
					.childEmit(
						ConflictView,
						`repo-ext-watcher:conflict:${keyA}`,
						ConflictViewEvents.RequestedClose(),
					)
					.mounted(ObserveViewportHeight, 300)
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-ext-watcher",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-ext-watcher",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [conflictA],
								changedFileCount: 1,
								operation: "rebase",
								operationIdentity: "rebase-merge:1:3:ext-1",
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 3,
						}),
					);
				expect(JSON.stringify(scene.view)).not.toContain(
					"repo-ext-watcher:conflict:",
				);

				// External CLI advances to next conflicted step -> new operationIdentity opens ConflictView again.
				scene
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-ext-watcher",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-ext-watcher",
							pageCount: 1,
							generation: 4,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [conflictB],
								changedFileCount: 1,
								operation: "rebase",
								operationIdentity: "rebase-merge:2:3:ext-2",
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 4,
						}),
					);
				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-ext-watcher:conflict:step-1:${keyB}"`,
				);

				// External CLI advances to another step conflicting on the SAME file -> increments key to remount editor.
				scene
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-ext-watcher",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-ext-watcher",
							pageCount: 1,
							generation: 5,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [conflictB],
								changedFileCount: 1,
								operation: "rebase",
								operationIdentity: "rebase-merge:3:3:ext-3",
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 5,
						}),
					);
				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-ext-watcher:conflict:step-2:${keyB}"`,
				);
			}),
	);

	it.effect(
		"confirms empty rebase Continue, avoids reusing pre-mutation watcher reloads, and surfaces unapplied autostash notices",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(3);
				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-empty-rebase",
					repositoryName: "canopy",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-empty-rebase",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits),
							workingCopy: {
								entries: [],
								changedFileCount: 0,
								operation: "rebase",
								operationIdentity: "rebase-merge:1:2:empty",
								canSkipOperation: true,
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300);

				// Pre-mutation watcher reload starts BEFORE Continue finishes -> must NOT be reused as post-Continue state.
				scene
					.subscription(
						"repositoryChanges",
						GraphViewMessage.ReceivedRepositoryChanged({
							repositoryId: "repo-empty-rebase",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-empty-rebase",
							pageCount: 1,
							generation: 2,
						}),
					)
					.keepPending(ReloadGraphPages);

				// Clicking Continue on an empty rebase stop opens confirmation before running git rebase --continue.
				scene.click(HtmlLocator.role("button", { name: "Continue" }));
				expect(JSON.stringify(scene.view)).toContain(
					'"key":"operation-dialog-1"',
				);
				scene
					.childEmit(
						SkipOperationDialog,
						"operation-dialog-1",
						SkipOperationDialogEvents.Confirmed({
							operation: "rebase",
							operationIdentity: "rebase-merge:1:2:empty",
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-empty-rebase",
							pageCount: 1,
							generation: 2,
						}),
						ContinueOperation,
					)
					.keepPending(ReloadGraphPages)
					.resolve(ContinueOperation, {
						operation: "rebase",
						command: "git rebase --continue",
						outcome: { kind: "completed" },
						notice: "Applying autostash saved changes to refs/stash.",
					})
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-empty-rebase",
							pageCount: 1,
							generation: 2,
						}),
					)
					// Resolving stale pre-mutation gen 2 immediately triggers fresh gen 3 post-mutation reload.
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: {
								entries: [],
								changedFileCount: 0,
								operation: "rebase",
								operationIdentity: "rebase-merge:1:2:empty",
								canSkipOperation: true,
							},
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-empty-rebase",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expectNone()
					.expect(Locator.text("Autostash not applied"))
					.toExist()
					.expect(
						Locator.text("Applying autostash saved changes to refs/stash."),
					)
					.toExist();
				expect(JSON.stringify(scene.view)).not.toContain(
					"repo-empty-rebase:conflict:",
				);
			}),
	);

	it.effect(
		"opens conflict view with stash label and Abort-only banner on conflicting apply, handles Abort failure and success (AC-029, AC-064, AC-065, AC-071, AC-082, AC-093)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(2);
				const baseHash = commits[0]?.hash ?? "commit-0000";
				const stash: StashEntry = {
					hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					baseCommit: baseHash,
					message: "On main: draft work",
					timestamp: 1_733_600_200,
					selector: "refs/stash@{0}",
				};
				const conflictEntry = makeTestWorkingCopyEntry(
					"src/app.ts",
					"unstaged",
					"conflicted",
				);
				const conflictKey = workingCopyEntryKey(conflictEntry);
				const stashRow = Locator.attr("data-stash-hash", stash.hash);
				const conflictedStatus: WorkingCopyStatus = {
					entries: [conflictEntry],
					changedFileCount: 1,
					operation: "none",
					operationIdentity: null,
					canSkipOperation: false,
					stashApply: {
						stashHash: stash.hash,
						stashMessage: stash.message,
					},
				};

				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-stash-conflict",
					repositoryName: "canopy",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-stash-conflict",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits, { stashes: [stash] }),
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.fire(stashRow, "contextmenu", { x: 80, y: 80 })
					.expectDefaultPrevented()
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.click(HtmlLocator.role("menuitem", { name: "Apply stash" }))
					.expectExact(
						ApplyStash.make({
							repositoryId: "repo-stash-conflict",
							stashHash: stash.hash,
							stashSelector: stash.selector,
							stashMessage: stash.message,
						}),
					)
					.resolve(
						ApplyStash,
						GraphViewMessage.SucceededApplyStash({
							actionLabel: "Apply stash",
							result: {
								kind: "conflicted",
								hash: stash.hash,
								message: stash.message,
								conflictCount: 1,
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-stash-conflict",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits, { stashes: [stash] }),
							extraPages: [],
							workingCopy: conflictedStatus,
							workingCopyError: null,
							generation: 2,
						}),
					)
					.expect(
						HtmlLocator.role("region", {
							name: "Stash “On main: draft work” applied with conflicts",
						}),
					)
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Continue" }))
					.toBeAbsent()
					.expect(HtmlLocator.role("button", { name: "Abort" }))
					.toBeDisabled(false);

				// ConflictView is opened with D18 stash incoming label.
				const serialized = JSON.stringify(scene.view);
				expect(serialized).toContain(
					`"key":"repo-stash-conflict:conflict:${conflictKey}"`,
				);
				expect(serialized).toContain(
					'"overrideIncomingLabel":"Incoming (On main: draft work)"',
				);

				// Busy operation gate disables Abort (AC-071).
				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-stash-conflict": "commit" },
					})
					.expect(HtmlLocator.role("button", { name: "Abort" }))
					.toBeDisabled()
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("button", { name: "Abort" }))
					.toBeDisabled(false);

				// Clicking Abort opens confirmation; Cancel does nothing; Confirm runs AbortStashApply.
				scene.click(HtmlLocator.role("button", { name: "Abort" }));
				expect(JSON.stringify(scene.view)).toContain(
					'"key":"abort-stash-apply-dialog-1"',
				);
				scene
					.childEmit(
						AbortStashApplyDialog,
						"abort-stash-apply-dialog-1",
						AbortStashApplyDialogEvents.Closed(),
					)
					.expectNone()
					.click(HtmlLocator.role("button", { name: "Abort" }))
					.childEmit(
						AbortStashApplyDialog,
						"abort-stash-apply-dialog-2",
						AbortStashApplyDialogEvents.Confirmed({ stashHash: stash.hash }),
					)
					.expectExact(
						AbortStashApply.make({
							repositoryId: "repo-stash-conflict",
							stashHash: stash.hash,
						}),
					)
					// Failure surfaces in conflict view command-error surface without retrying (AC-093).
					.resolve(
						AbortStashApply,
						GraphViewMessage.FinishedAbortStashApply({
							error: {
								message: "Another git process is running.",
								output: "Unable to create index.lock",
								command: "git checkout HEAD",
								exitCode: 128,
								failureClass: {
									kind: "IndexLocked",
									lockPath: "/tmp/repo/.git/index.lock",
								},
							},
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-stash-conflict",
							pageCount: 1,
							generation: 3,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits, { stashes: [stash] }),
							extraPages: [],
							workingCopy: conflictedStatus,
							workingCopyError: null,
							generation: 3,
						}),
					)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Abort stash apply/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Another git process is running/u);

				// Confirming Abort again succeeds and clears banner and conflict view while keeping stash.
				scene
					.click(HtmlLocator.role("button", { name: "Abort" }))
					.childEmit(
						AbortStashApplyDialog,
						"abort-stash-apply-dialog-3",
						AbortStashApplyDialogEvents.Confirmed({ stashHash: stash.hash }),
					)
					.expectExact(
						AbortStashApply.make({
							repositoryId: "repo-stash-conflict",
							stashHash: stash.hash,
						}),
					)
					.resolve(
						AbortStashApply,
						GraphViewMessage.FinishedAbortStashApply({ error: null }),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-stash-conflict",
							pageCount: 1,
							generation: 4,
						}),
					)
					// Held stash apply is invalidated immediately before reload finishes so Abort cannot re-fire.
					.expect(
						HtmlLocator.role("region", {
							name: "Stash “On main: draft work” applied with conflicts",
						}),
					)
					.toBeAbsent()
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits, { stashes: [stash] }),
							extraPages: [],
							workingCopy: EMPTY_WORKING_COPY_STATUS,
							workingCopyError: null,
							generation: 4,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(
						HtmlLocator.role("region", {
							name: "Stash “On main: draft work” applied with conflicts",
						}),
					)
					.toBeAbsent()
					.expect(stashRow)
					.toExist();
				expect(JSON.stringify(scene.view)).not.toContain(
					"repo-stash-conflict:conflict:",
				);
			}),
	);

	it.effect(
		"removes stash-apply banner when last conflict resolves and opens generic conflict view without banner after relaunch (AC-083, AC-089)",
		() =>
			Effect.gen(function* () {
				const commits = makeChainCommits(2);
				const baseHash = commits[0]?.hash ?? "commit-0000";
				const stash: StashEntry = {
					hash: "cccccccccccccccccccccccccccccccccccccccc",
					baseCommit: baseHash,
					message: "On main: resolve me",
					timestamp: 1_733_600_250,
					selector: "refs/stash@{0}",
				};
				const conflictEntry = makeTestWorkingCopyEntry(
					"src/a.ts",
					"unstaged",
					"conflicted",
				);
				const cleanAppliedEntry = makeTestWorkingCopyEntry(
					"src/a.ts",
					"staged",
					"modified",
				);
				const conflictKey = workingCopyEntryKey(conflictEntry);
				const wcRow = Locator.attr("data-row-kind", "working-copy");

				// AC-083: resolving the last conflicted file drops the banner and keeps changes + stash.
				const resolveScene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-stash-resolve",
					repositoryName: "canopy",
				});
				resolveScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-stash-resolve",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits, { stashes: [stash] }),
							workingCopy: {
								entries: [conflictEntry],
								changedFileCount: 1,
								operation: "none",
								operationIdentity: null,
								canSkipOperation: false,
								stashApply: {
									stashHash: stash.hash,
									stashMessage: stash.message,
								},
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(
						HtmlLocator.role("region", {
							name: "Stash “On main: resolve me” applied with conflicts",
						}),
					)
					.toExist()
					.click(HtmlLocator.role("button", { name: "Resolve conflicts" }))
					.childEmit(
						ConflictView,
						`repo-stash-resolve:conflict:${conflictKey}`,
						ConflictViewEvents.ResolvedFile({
							path: "src/a.ts",
							remainingConflictCount: 0,
						}),
					)
					.expectExact(
						ReloadGraphPages.make({
							repositoryId: "repo-stash-resolve",
							pageCount: 1,
							generation: 2,
						}),
					)
					.resolve(
						ReloadGraphPages,
						GraphViewMessage.SucceededReloadGraph({
							snapshot: makeSnapshot(commits, { stashes: [stash] }),
							extraPages: [],
							workingCopy: {
								entries: [cleanAppliedEntry],
								changedFileCount: 1,
								operation: "none",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 2,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(
						HtmlLocator.role("region", {
							name: "Stash “On main: resolve me” applied with conflicts",
						}),
					)
					.toBeAbsent()
					.expect(wcRow)
					.toExist()
					.expect(Locator.attr("data-stash-hash", stash.hash))
					.toExist();

				// AC-089: conflicted files without a running operation or held stash apply
				// show no operation banner, appear in the working-copy node, and open generic ConflictView.
				const relaunchScene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-ac089",
					repositoryName: "canopy",
				});
				relaunchScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(
						LoadGraphSnapshot.make({
							repositoryId: "repo-ac089",
							generation: 1,
						}),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(commits, { stashes: [stash] }),
							workingCopy: {
								entries: [conflictEntry],
								changedFileCount: 1,
								operation: "none",
								operationIdentity: null,
								canSkipOperation: false,
							},
							workingCopyError: null,
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.expect(Locator.attr("data-banner", "operation"))
					.toBeAbsent()
					.click(wcRow)
					.childEmit(
						WorkingCopyPanel,
						"repo-ac089:working-copy",
						WorkingCopyPanelEvents.SelectedEntry({ entryKey: conflictKey }),
					);
				const relaunchSerialized = JSON.stringify(relaunchScene.view);
				expect(relaunchSerialized).toContain(
					`"key":"repo-ac089:conflict:${conflictKey}"`,
				);
				expect(relaunchSerialized).toContain('"overrideIncomingLabel":null');
			}),
	);
});
