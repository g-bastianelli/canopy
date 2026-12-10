import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { CommitDetailEvents, CommitDetailPanel } from "../commit-detail";
import type {
	CommandError,
	GraphCommit,
	GraphSnapshot,
	HistoryPage,
	WorktreeInfo,
} from "../ipc/bindings";
import {
	GraphViewEvents,
	GraphViewNoDeps,
	LoadGraphSnapshot,
	LoadNextHistoryPage,
	ReloadGraphPages,
} from "./graph-view";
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
							},
						]
					: [],
			remoteBranches: [],
			tags: [],
		},
		worktrees: [...(options.worktrees ?? [])],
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
					.expectExact(
						LoadGraphSnapshot.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot: makeSnapshot(initialCommits),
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
							},
							{
								name: "feature/local-only",
								refName: "refs/heads/feature/local-only",
								target: commits[1].hash,
								upstream: null,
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
							},
							{
								name: "origin/renovate",
								refName: "refs/remotes/origin/renovate",
								remote: "origin",
								branch: "renovate",
								target: commits[2]!.hash,
								isDefault: false,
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
					.expect(HtmlLocator.role("status"))
					.toHaveText("Loading graph for canopy\u2026")
					.expectExact(
						LoadGraphSnapshot.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadGraphSnapshot,
						GraphViewMessage.SucceededLoadSnapshot({
							snapshot,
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
					.expect(Locator.attr("data-ref-kind", "head"))
					.toHaveAttribute("data-has-remote", "true")
					.expect(Locator.attr("data-ref-kind", "head"))
					.toHaveText("main")
					.expect(Locator.className("ref-pill-more"))
					.toHaveText("+1")
					.expect(Locator.attr("data-ref-kind", "tag"))
					.toHaveText("v1.0.0")
					.expect(Locator.attr("data-ref-kind", "local"))
					.toHaveText("feature/local-only")
					.expect(Locator.attr("data-ref-kind", "remote"))
					.toHaveText("origin/renovate")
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
				const scene = yield* HtmlScene.make(GraphViewNoDeps, {
					repositoryId: "repo-detail",
					repositoryName: "canopy",
				});

				scene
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
							generation: 1,
						}),
					)
					.mounted(ObserveViewportHeight, 300)
					.click(Locator.text("Commit message 0"))
					.expectNone()
					.expect(Locator.attr("data-commit-hash", commits[0]!.hash))
					.toHaveAttribute("aria-selected", "true");

				expect(JSON.stringify(scene.view)).toContain(
					`"key":"repo-detail:${commits[0]!.hash}"`,
				);

				scene
					.childEmit(
						CommitDetailPanel,
						`repo-detail:${commits[0]!.hash}`,
						CommitDetailEvents.SelectedParent({ hash: commits[1]!.hash }),
					)
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(Locator.attr("data-commit-hash", commits[1]!.hash))
					.toHaveAttribute("aria-selected", "true")
					.childEmit(
						CommitDetailPanel,
						`repo-detail:${commits[1]!.hash}`,
						CommitDetailEvents.RequestedClose(),
					)
					.expectNone()
					.expect(Locator.attr("data-commit-hash", commits[1]!.hash))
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
					.expect(Locator.attr("aria-label", "1 more refs"))
					.toHaveAttribute("aria-expanded", "false")
					.click(HtmlLocator.role("button", { name: "1 more refs" }))
					.expectNone()
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
					.toHaveAttribute("aria-expanded", "true")
					.fireDocument("keydown", { key: "Escape" })
					.expectDefaultPrevented()
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
					.toHaveAttribute("aria-expanded", "false")
					.click(HtmlLocator.role("button", { name: "1 more refs" }))
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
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
								name: "wt-second",
								path: "/repos/wt-second",
								isMissing: false,
								missingReason: null,
							},
						}),
					)
					.expect(HtmlLocator.role("button", { name: "1 more refs" }))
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
						},
						localBranches: [
							{
								name: "main",
								refName: "refs/heads/main",
								target: commits[0]!.hash,
								upstream: null,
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
						},
						localBranches: [
							{
								name: "main",
								refName: "refs/heads/main",
								target: commits[0]!.hash,
								upstream: null,
							},
							{
								name: "feat-two",
								refName: "refs/heads/feat-two",
								target: commits[1]!.hash,
								upstream: null,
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
});
