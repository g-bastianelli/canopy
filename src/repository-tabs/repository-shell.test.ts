import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { GraphView, GraphViewEvents } from "../graph";
import type {
	CommandError,
	ExecutablesInfo,
	TabEntry,
	TabsSnapshot,
} from "../ipc/bindings";
import {
	EMPTY_PULL_REQUEST_STATE,
	PullRequestStateKey,
} from "../pull-requests";
import {
	EMPTY_SYNC_STATE,
	FetchAllRemotes,
	PullCurrentBranch,
	PullStrategyDialog,
	PullStrategyDialogEvents,
	PushCurrentBranch,
	PushRejectedDialog,
	PushRejectedDialogEvents,
	PushRemoteDialog,
	PushRemoteDialogEvents,
	SyncStateKey,
} from "../sync";
import { OperationStateKey } from "./operation-gate";
import {
	CloseRepositoryTab,
	LoadEnvironment,
	OpenRepositoryTab,
	OpenWorktree,
	PickRepositoryFolder,
	RepositoryShellNoDeps,
	RestoreTabs,
	SetActiveTab,
} from "./repository-shell";
import { RepositoryShellMessage } from "./repository-shell-model";
import { applyPullFailure } from "./sync-shell";
import { openRepositoryButtonRef } from "./repository-shell-view";

const installedEnv: ExecutablesInfo = {
	git: "/opt/homebrew/bin/git",
	gh: "/opt/homebrew/bin/gh",
	paradev: null,
	pathSource: "loginShell",
};

const missingGitEnv: ExecutablesInfo = {
	git: null,
	gh: null,
	paradev: null,
	pathSource: "loginShell",
};

const tabOne: TabEntry = {
	status: "open",
	id: "tab-1",
	repository: { id: "repo-1", name: "canopy" },
};

const tabTwo: TabEntry = {
	status: "open",
	id: "tab-2",
	repository: { id: "repo-2", name: "notom-platform" },
};

const tabThree: TabEntry = {
	status: "open",
	id: "tab-3",
	repository: { id: "repo-3", name: "paradev" },
};

const goneTabTwo: TabEntry = {
	status: "notFound",
	id: "tab-2",
	name: "gone-repo",
	path: "/tmp/gone-repo",
	reason: "Folder no longer exists.",
};

const emptySnapshot: TabsSnapshot = {
	tabs: [],
	activeTabId: null,
	revision: 1,
};

const twoTabsSnapshot: TabsSnapshot = {
	tabs: [tabOne, tabTwo],
	activeTabId: "tab-1",
	revision: 2,
};

const threeTabsSnapshot: TabsSnapshot = {
	tabs: [tabOne, tabTwo, tabThree],
	activeTabId: "tab-3",
	revision: 3,
};

describe("RepositoryShell Story", () => {
	it.effect(
		"checks git at startup and restores tabs only when git is installed (AC-005, AC-007)",
		() =>
			Effect.gen(function* () {
				const storyMissing = yield* Story.make(RepositoryShellNoDeps, {});
				storyMissing
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: missingGitEnv,
						}),
					)
					.expectNone();
				expect(storyMissing.model.phase).toBe("missingGit");
				expect(storyMissing.model.tabs).toEqual([]);

				const storyReady = yield* Story.make(RepositoryShellNoDeps, {});
				storyReady
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					);

				expect(storyReady.model.phase).toBe("ready");
				expect(storyReady.model.tabs).toEqual(twoTabsSnapshot.tabs);
				expect(storyReady.model.activeTabId).toBe("tab-1");
			}),
	);

	it.effect(
		"opens a repository via folder picker and keeps tabs unchanged on non-git failure (AC-001, AC-002, AC-093)",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(RepositoryShellNoDeps, {});
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: emptySnapshot,
						}),
					);

				story
					.send(RepositoryShellMessage.RequestedOpenRepository())
					.expectExact(PickRepositoryFolder.make({}))
					.resolve(
						PickRepositoryFolder,
						RepositoryShellMessage.CompletedPickFolder({ path: null }),
					)
					.expectNone();
				expect(story.model.tabs).toEqual([]);

				const notRepoError: CommandError = {
					message: "`/tmp/plain` is not inside a git working copy.",
					output: "fatal: not a git repository",
					command: "git rev-parse --show-toplevel",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				story
					.send(RepositoryShellMessage.RequestedOpenRepository())
					.expectExact(PickRepositoryFolder.make({}))
					.resolve(
						PickRepositoryFolder,
						RepositoryShellMessage.CompletedPickFolder({ path: "/tmp/plain" }),
					)
					.expectExact(OpenRepositoryTab.make({ path: "/tmp/plain" }))
					.resolve(
						OpenRepositoryTab,
						RepositoryShellMessage.FailedOpenTab({ error: notRepoError }),
					)
					.expectNone();

				expect(story.model.tabs).toEqual([]);
				expect(story.model.shellError).toEqual({
					action: "Open repository",
					error: notRepoError,
				});

				story
					.send(RepositoryShellMessage.RequestedOpenRepository())
					.expectExact(PickRepositoryFolder.make({}))
					.resolve(
						PickRepositoryFolder,
						RepositoryShellMessage.CompletedPickFolder({ path: "/tmp/canopy" }),
					)
					.expectExact(OpenRepositoryTab.make({ path: "/tmp/canopy" }))
					.resolve(
						OpenRepositoryTab,
						RepositoryShellMessage.SucceededOpenTab({
							snapshot: {
								tabs: [tabOne],
								activeTabId: "tab-1",
								revision: 2,
							},
						}),
					);
				expect(story.model.shellError).toBeNull();
				expect(story.model.activeTabId).toBe("tab-1");
			}),
	);

	it.effect(
		"switches tabs optimistically, preserves newer selection across close, and reverts on save failure",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(RepositoryShellNoDeps, {});
				story
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "fetch" },
					})
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: threeTabsSnapshot,
						}),
					);

				// With tab-3 active (revision 3), close tab-1 and immediately select tab-2 before close resolves.
				story
					.send(RepositoryShellMessage.ClickedCloseTab({ tabId: "tab-1" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.keepPending(CloseRepositoryTab)
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-2" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						SetActiveTab.make({
							tabId: "tab-2",
							revision: 2,
						}),
					);
				expect(story.model.activeTabId).toBe("tab-2");

				// Close finishes first with snapshot still naming tab-3 active; newer pending tab-2 survives.
				const afterClose1: TabsSnapshot = {
					tabs: threeTabsSnapshot.tabs.slice(1),
					activeTabId: "tab-3",
					revision: 4,
				};
				story.resolve(
					CloseRepositoryTab,
					RepositoryShellMessage.SucceededCloseTab({
						snapshot: afterClose1,
						tabId: "tab-1",
					}),
				);
				expect(story.model.activeTabId).toBe("tab-2");

				story.resolve(
					SetActiveTab.make({ tabId: "tab-2", revision: 2 }),
					RepositoryShellMessage.SucceededSetActiveTab({
						snapshot: { ...afterClose1, activeTabId: "tab-2", revision: 5 },
						revision: 2,
					}),
				);
				expect(story.model.activeTabId).toBe("tab-2");
				expect(story.model.pendingSelection).toBe(false);

				// FailedSetActiveTab reverts activeTabId to confirmedActiveTabId so UI matches disk.
				const persistError: CommandError = {
					message: "Failed to save open tabs",
					output: "Disk full",
					command: null,
					exitCode: null,
					failureClass: { kind: "Other" },
				};
				story
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-3" }))
					.expectExact(
						SetActiveTab.make({
							tabId: "tab-3",
							revision: 3,
						}),
					)
					.resolve(
						SetActiveTab.make({ tabId: "tab-3", revision: 3 }),
						RepositoryShellMessage.FailedSetActiveTab({
							error: persistError,
							revision: 3,
						}),
					);
				expect(story.model.activeTabId).toBe("tab-2");
				expect(story.model.shellError?.error).toEqual(persistError);
			}),
	);

	it.effect(
		"rejects stale snapshot responses and rolls back chained selection failures to confirmed tab",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(RepositoryShellNoDeps, {});
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: {
								...threeTabsSnapshot,
								activeTabId: "tab-1",
								revision: 3,
							},
						}),
					);

				// Rapid A -> B -> C where B and C both fail: UI must roll back to A (not B).
				const saveFailure: CommandError = {
					message: "Failed to save open tabs",
					output: "Read-only",
					command: null,
					exitCode: null,
					failureClass: { kind: "Other" },
				};
				story
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-2" }))
					.expectExact(SetActiveTab.make({ tabId: "tab-2", revision: 2 }))
					.keepPending(SetActiveTab)
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-3" }))
					.expectExact(
						SetActiveTab.make({ tabId: "tab-2", revision: 2 }),
						SetActiveTab.make({ tabId: "tab-3", revision: 3 }),
					)
					.resolve(
						SetActiveTab.make({ tabId: "tab-2", revision: 2 }),
						RepositoryShellMessage.FailedSetActiveTab({
							error: saveFailure,
							revision: 2,
						}),
					)
					.resolve(
						SetActiveTab.make({ tabId: "tab-3", revision: 3 }),
						RepositoryShellMessage.FailedSetActiveTab({
							error: saveFailure,
							revision: 3,
						}),
					);
				expect(story.model.activeTabId).toBe("tab-1");
				expect(story.model.confirmedActiveTabId).toBe("tab-1");
				expect(story.model.pendingSelection).toBe(false);

				// Late SetActiveTab snapshot (lower backend revision) arriving after CloseTab must not revive closed tab-1.
				story
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-2" }))
					.expectExact(SetActiveTab.make({ tabId: "tab-2", revision: 4 }))
					.keepPending(SetActiveTab)
					.send(RepositoryShellMessage.ClickedCloseTab({ tabId: "tab-1" }))
					.expectExact(
						SetActiveTab.make({ tabId: "tab-2", revision: 4 }),
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: "tab-2",
							selectionRevision: 4,
						}),
					)
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: "tab-2",
							selectionRevision: 4,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: threeTabsSnapshot.tabs.slice(1),
								activeTabId: "tab-2",
								revision: 5,
							},
							tabId: "tab-1",
						}),
					)
					.resolve(
						SetActiveTab.make({ tabId: "tab-2", revision: 4 }),
						RepositoryShellMessage.SucceededSetActiveTab({
							snapshot: {
								...threeTabsSnapshot,
								activeTabId: "tab-2",
								revision: 4,
							},
							revision: 4,
						}),
					);

				expect(story.model.tabs.map((tab) => tab.id)).toEqual([
					"tab-2",
					"tab-3",
				]);
				expect(story.model.activeTabId).toBe("tab-2");
				expect(story.model.pendingSelection).toBe(false);
			}),
	);

	it.effect(
		"keeps pending switches valid across open completion and applies delayed newer snapshots after switch failure",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(RepositoryShellNoDeps, {});
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: {
								...threeTabsSnapshot,
								activeTabId: "tab-1",
								revision: 3,
							},
						}),
					);

				// Open a repository while the user clicks tab-2: OpenTab saves first (rev 4), SetActiveTab saves second (rev 5).
				story
					.send(RepositoryShellMessage.RequestedOpenRepository())
					.expectExact(PickRepositoryFolder.make({}))
					.resolve(
						PickRepositoryFolder,
						RepositoryShellMessage.CompletedPickFolder({ path: "/tmp/delta" }),
					)
					.expectExact(OpenRepositoryTab.make({ path: "/tmp/delta" }))
					.keepPending(OpenRepositoryTab)
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-2" }))
					.expectExact(
						OpenRepositoryTab.make({ path: "/tmp/delta" }),
						SetActiveTab.make({ tabId: "tab-2", revision: 2 }),
					)
					.resolve(
						OpenRepositoryTab,
						RepositoryShellMessage.SucceededOpenTab({
							snapshot: {
								tabs: [
									...threeTabsSnapshot.tabs,
									{
										status: "open",
										id: "tab-4",
										repository: { id: "repo-4", name: "delta" },
									},
								],
								activeTabId: "tab-4",
								revision: 4,
							},
						}),
					);
				expect(story.model.activeTabId).toBe("tab-2");
				expect(story.model.confirmedActiveTabId).toBe("tab-4");
				expect(story.model.pendingSelection).toBe(true);

				const tabFour: TabEntry = {
					status: "open",
					id: "tab-4",
					repository: { id: "repo-4", name: "delta" },
				};
				const fourTabs = [...threeTabsSnapshot.tabs, tabFour];
				story.resolve(
					SetActiveTab.make({ tabId: "tab-2", revision: 2 }),
					RepositoryShellMessage.SucceededSetActiveTab({
						snapshot: {
							tabs: fourTabs,
							activeTabId: "tab-2",
							revision: 5,
						},
						revision: 2,
					}),
				);
				expect(story.model.activeTabId).toBe("tab-2");
				expect(story.model.confirmedActiveTabId).toBe("tab-2");
				expect(story.model.pendingSelection).toBe(false);

				// Rapid concurrent clicks to tab-3 (rev 3) then tab-1 (rev 4):
				// both dispatch immediately to backend; tab-1 fails first (rolling back to tab-2)
				// and delayed tab-3 succeeds with higher snapshot revision (settling UI to tab-3).
				const switchError: CommandError = {
					message: "Failed to save open tabs",
					output: "IO error",
					command: null,
					exitCode: null,
					failureClass: { kind: "Other" },
				};
				story
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-3" }))
					.expectExact(SetActiveTab.make({ tabId: "tab-3", revision: 3 }))
					.keepPending(SetActiveTab)
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-1" }))
					.expectExact(
						SetActiveTab.make({ tabId: "tab-3", revision: 3 }),
						SetActiveTab.make({ tabId: "tab-1", revision: 4 }),
					);
				story
					.resolve(
						SetActiveTab.make({ tabId: "tab-1", revision: 4 }),
						RepositoryShellMessage.FailedSetActiveTab({
							error: switchError,
							revision: 4,
						}),
					)
					.resolve(
						SetActiveTab.make({ tabId: "tab-3", revision: 3 }),
						RepositoryShellMessage.SucceededSetActiveTab({
							snapshot: {
								tabs: fourTabs,
								activeTabId: "tab-3",
								revision: 6,
							},
							revision: 3,
						}),
					)
					.expectNone();
				expect(story.model.activeTabId).toBe("tab-3");
				expect(story.model.confirmedActiveTabId).toBe("tab-3");
				expect(story.model.pendingSelection).toBe(false);
			}),
	);

	it.effect(
		"tracks multiple concurrent pending closes independently without duplicate commands",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(RepositoryShellNoDeps, {});
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					);

				story
					.send(RepositoryShellMessage.ClickedCloseTab({ tabId: "tab-1" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.keepPending(CloseRepositoryTab)
					.send(RepositoryShellMessage.ClickedCloseTab({ tabId: "tab-2" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						CloseRepositoryTab.make({
							tabId: "tab-2",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.keepPending(CloseRepositoryTab)
					// Duplicate close on tab-1 is ignored while still pending.
					.send(RepositoryShellMessage.ClickedCloseTab({ tabId: "tab-1" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						CloseRepositoryTab.make({
							tabId: "tab-2",
							activeTabId: null,
							selectionRevision: null,
						}),
					);

				expect(story.model.closingTabIds).toEqual(["tab-1", "tab-2"]);

				story
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [tabTwo],
								activeTabId: "tab-2",
								revision: 3,
							},
							tabId: "tab-1",
						}),
					)
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-2",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: { ...emptySnapshot, revision: 4 },
							tabId: "tab-2",
						}),
					);

				expect(story.model.closingTabIds).toEqual([]);
				expect(story.model.tabs).toEqual([]);
			}),
	);

	it.effect(
		"reconciles removed pending selection, clears retried switch errors, ignores superseded failures, and clears pendingSelection on close",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(RepositoryShellNoDeps, {});
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: {
								...threeTabsSnapshot,
								activeTabId: "tab-1",
								revision: 1,
							},
						}),
					);

				// Switch to tab-2 fails, then retry succeeds after a newer snapshot already holds tab-2 -> clears switch error.
				const switchError: CommandError = {
					message: "Failed to save open tabs",
					output: "Busy",
					command: null,
					exitCode: null,
					failureClass: { kind: "Other" },
				};
				story
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-2" }))
					.expectExact(SetActiveTab.make({ tabId: "tab-2", revision: 2 }))
					.resolve(
						SetActiveTab.make({ tabId: "tab-2", revision: 2 }),
						RepositoryShellMessage.FailedSetActiveTab({
							error: switchError,
							revision: 2,
						}),
					);
				expect(story.model.shellError?.action).toBe("Switch tab");

				story
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-2" }))
					.expectExact(SetActiveTab.make({ tabId: "tab-2", revision: 3 }))
					.keepPending(SetActiveTab)
					.send(
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [tabOne, tabTwo, tabThree],
								activeTabId: "tab-2",
								revision: 4,
							},
							tabId: "tab-99",
						}),
					);
				expect(story.model.shellError?.action).toBe("Switch tab");

				story.resolve(
					SetActiveTab.make({ tabId: "tab-2", revision: 3 }),
					RepositoryShellMessage.SucceededSetActiveTab({
						snapshot: {
							tabs: [tabOne, tabTwo, tabThree],
							activeTabId: "tab-2",
							revision: 4,
						},
						revision: 3,
					}),
				);
				expect(story.model.shellError).toBeNull();
				expect(story.model.pendingSelection).toBe(false);

				// Unrelated error (Close tab) is preserved across a succeeding switch,
				// while a superseded switch failure does not overwrite active UI or error.
				const closeError: CommandError = {
					message: "Close failed",
					output: "IO error",
					command: null,
					exitCode: null,
					failureClass: { kind: "Other" },
				};
				story
					.send(
						RepositoryShellMessage.FailedCloseTab({
							error: closeError,
							tabId: "tab-3",
						}),
					)
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-1" }))
					.expectExact(SetActiveTab.make({ tabId: "tab-1", revision: 4 }))
					.keepPending(SetActiveTab)
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-3" }))
					.expectExact(
						SetActiveTab.make({ tabId: "tab-1", revision: 4 }),
						SetActiveTab.make({ tabId: "tab-3", revision: 5 }),
					)
					.resolve(
						SetActiveTab.make({ tabId: "tab-1", revision: 4 }),
						RepositoryShellMessage.FailedSetActiveTab({
							error: switchError,
							revision: 4,
						}),
					);
				// Superseded failure rev 4 is ignored cleanly without replacing closeError or tab-3 selection.
				expect(story.model.activeTabId).toBe("tab-3");
				expect(story.model.shellError).toEqual({
					action: "Close tab",
					error: closeError,
				});

				// When tab-3 is absent in a higher-revision SetActiveSuccess from rev 4,
				// pending selection reconciles to snapshot.activeTabId instead of orphaned tab-3.
				story.resolve(
					SetActiveTab.make({ tabId: "tab-3", revision: 5 }),
					RepositoryShellMessage.SucceededSetActiveTab({
						snapshot: {
							tabs: [tabOne, tabTwo],
							activeTabId: "tab-1",
							revision: 5,
						},
						revision: 4,
					}),
				);
				expect(story.model.activeTabId).toBe("tab-1");
				expect(story.model.pendingSelection).toBe(false);

				// Pending close removing pending tab clears pendingSelection so next close carries no stale revision.
				story
					.send(RepositoryShellMessage.ClickedTab({ tabId: "tab-2" }))
					.expectExact(SetActiveTab.make({ tabId: "tab-2", revision: 6 }))
					.keepPending(SetActiveTab)
					.send(
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [tabOne],
								activeTabId: "tab-1",
								revision: 6,
							},
							tabId: "tab-2",
						}),
					);
				expect(story.model.activeTabId).toBe("tab-1");
				expect(story.model.pendingSelection).toBe(false);

				story
					.send(RepositoryShellMessage.ClickedCloseTab({ tabId: "tab-1" }))
					.expectExact(
						SetActiveTab.make({ tabId: "tab-2", revision: 6 }),
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.resolve(
						SetActiveTab.make({ tabId: "tab-2", revision: 6 }),
						RepositoryShellMessage.SucceededSetActiveTab({
							snapshot: {
								tabs: [tabOne],
								activeTabId: "tab-1",
								revision: 6,
							},
							revision: 6,
						}),
					)
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [],
								activeTabId: null,
								revision: 7,
							},
							tabId: "tab-1",
						}),
					)
					.expectNone();
			}),
	);
});

describe("RepositoryShell Scene", () => {
	it.effect(
		"renders missing-git install instructions and opens no repository (AC-007)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: missingGitEnv,
						}),
					)
					.expect(HtmlLocator.role("heading", { name: "Git is required" }))
					.toExist()
					.expect(Locator.text("xcode-select --install"))
					.toExist()
					.expect(Locator.text("brew install git"))
					.toExist()
					.expect(HtmlLocator.role("tablist"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"renders tabs, keyboard arrow navigation, running operation strip, not-found state, Cmd+O/Cmd+W shortcuts, and command errors",
		() =>
			Effect.gen(function* () {
				const mixedSnapshot: TabsSnapshot = {
					tabs: [tabOne, goneTabTwo],
					activeTabId: "tab-1",
					revision: 1,
				};

				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "fetch" },
					})
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: mixedSnapshot,
						}),
					)
					.expect(HtmlLocator.role("tab", { name: "canopy" }))
					.toHaveAttribute("aria-selected", "true")
					.expect(HtmlLocator.role("tab", { name: "canopy" }))
					.toHaveAttribute("aria-controls", "tab-panel-tab-1")
					.expect(HtmlLocator.role("tab", { name: "canopy" }))
					.toHaveAttribute("tabindex", "0")
					.expect(HtmlLocator.role("tab", { name: "gone-repo" }))
					.toHaveAttribute("aria-controls", false)
					.expect(HtmlLocator.role("tab", { name: "gone-repo" }))
					.toHaveAttribute("tabindex", "-1")
					.expect(HtmlLocator.role("status"))
					.toHaveText("Running fetch\u2026")
					.expect(HtmlLocator.role("tabpanel", { name: "canopy" }))
					.toHaveAttribute("id", "tab-panel-tab-1")
					// ArrowRight navigates to not-found tab with roving focus while repo-1 runs (AC-016 + AC-006).
					.keydown(HtmlLocator.role("tab", { name: "canopy" }), "ArrowRight")
					.expectDefaultPrevented()
					.expectExact(
						SetActiveTab.make({
							tabId: "tab-2",
							revision: 2,
						}),
						HtmlCommand.Focus,
					)
					.resolve(HtmlCommand.Focus, { found: true })
					.resolve(
						SetActiveTab.make({ tabId: "tab-2", revision: 2 }),
						RepositoryShellMessage.SucceededSetActiveTab({
							snapshot: {
								...mixedSnapshot,
								activeTabId: "tab-2",
								revision: 2,
							},
							revision: 2,
						}),
					)
					.focus(HtmlLocator.role("tab", { name: "gone-repo" }))
					.expect(HtmlLocator.role("tab", { name: "gone-repo" }))
					.toHaveAttribute("aria-controls", "tab-panel-tab-2")
					.expect(HtmlLocator.role("tab", { name: "canopy" }))
					.toHaveAttribute("aria-controls", false)
					.expect(HtmlLocator.role("tabpanel", { name: "gone-repo" }))
					.toHaveAttribute("id", "tab-panel-tab-2")
					.expect(HtmlLocator.role("heading", { name: "Repository not found" }))
					.toExist()
					.expect(Locator.text("/tmp/gone-repo"))
					.toExist()
					// Close the focused not-found tab with Cmd+W: restores focus to replacement tab-1.
					.fireDocument("keydown", { key: "w", meta: true })
					.expectDefaultPrevented()
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-2",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-2",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [tabOne],
								activeTabId: "tab-1",
								revision: 3,
							},
							tabId: "tab-2",
						}),
					)
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.focus(HtmlLocator.role("tab", { name: "canopy" }))
					.expect(HtmlLocator.role("tab", { name: "gone-repo" }))
					.toBeAbsent()
					// Closing the final focused tab moves focus to Open Repository.
					.fireDocument("keydown", { key: "w", meta: true })
					.expectDefaultPrevented()
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [],
								activeTabId: null,
								revision: 4,
							},
							tabId: "tab-1",
						}),
					)
					.expectExact(HtmlCommand.Focus.make({ ref: openRepositoryButtonRef }))
					.resolve(HtmlCommand.Focus, { found: true })
					// Cmd+O error surface renders backend error with git output (AC-093).
					.fireDocument("keydown", { key: "o", meta: true })
					.expectDefaultPrevented()
					.expectExact(PickRepositoryFolder.make({}))
					.resolve(
						PickRepositoryFolder,
						RepositoryShellMessage.CompletedPickFolder({ path: "/tmp/plain" }),
					)
					.expectExact(OpenRepositoryTab.make({ path: "/tmp/plain" }))
					.resolve(
						OpenRepositoryTab,
						RepositoryShellMessage.FailedOpenTab({
							error: {
								message: "`/tmp/plain` is not inside a git working copy.",
								output: "fatal: not a git repository",
								command: "git rev-parse --show-toplevel",
								exitCode: 128,
								failureClass: { kind: "Other" },
							},
						}),
					)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/\/tmp\/plain/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/fatal: not a git repository/u)
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"does not move focus when closing a tab while focus is elsewhere in the shell",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.focus(HtmlLocator.role("tab", { name: "canopy" }))
					.blur(HtmlLocator.role("tab", { name: "canopy" }))
					.click(HtmlLocator.role("button", { name: "Close canopy" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [tabTwo],
								activeTabId: "tab-2",
								revision: 3,
							},
							tabId: "tab-1",
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("tab", { name: "canopy" }))
					.toBeAbsent();
			}),
	);

	it.effect(
		"restores focus when closing multiple tabs arrives out of order via another command response",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: {
								...threeTabsSnapshot,
								activeTabId: "tab-1",
								revision: 1,
							},
						}),
					)
					.focus(HtmlLocator.role("tab", { name: "canopy" }))
					.fireDocument("keydown", { key: "w", meta: true })
					.expectDefaultPrevented()
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.keepPending(CloseRepositoryTab)
					.click(HtmlLocator.role("button", { name: "Close notom-platform" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						CloseRepositoryTab.make({
							tabId: "tab-2",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					// Even though tab-2's close reply settles first (named tabId: "tab-2"),
					// it already removes focused tab-1 and therefore restores focus to tab-3.
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-2",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [tabThree],
								activeTabId: "tab-3",
								revision: 3,
							},
							tabId: "tab-2",
						}),
					)
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						HtmlCommand.Focus,
					)
					.resolve(HtmlCommand.Focus, { found: true })
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [tabTwo, tabThree],
								activeTabId: "tab-2",
								revision: 2,
							},
							tabId: "tab-1",
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("tab", { name: "paradev" }))
					.toHaveAttribute("aria-controls", "tab-panel-tab-3");
			}),
	);

	it.effect(
		"retargets focus to the surviving tab when consecutive close replies arrive before render",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(RepositoryShellNoDeps, {});
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: {
								...threeTabsSnapshot,
								activeTabId: "tab-1",
								revision: 1,
							},
						}),
					)
					.send(RepositoryShellMessage.FocusedTabTrigger({ tabId: "tab-1" }))
					.send(RepositoryShellMessage.ClickedCloseTab({ tabId: "tab-1" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.keepPending(CloseRepositoryTab)
					.send(RepositoryShellMessage.ClickedCloseTab({ tabId: "tab-2" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						CloseRepositoryTab.make({
							tabId: "tab-2",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [tabTwo, tabThree],
								activeTabId: "tab-2",
								revision: 2,
							},
							tabId: "tab-1",
						}),
					)
					// First close queues focus for tab-2, then tab-2's close reply removes tab-2
					// before focus runs; second close still retargets focus to surviving tab-3.
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-2",
							activeTabId: null,
							selectionRevision: null,
						}),
						HtmlCommand.Focus,
					)
					.keepPending(HtmlCommand.Focus)
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-2",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [tabThree],
								activeTabId: "tab-3",
								revision: 3,
							},
							tabId: "tab-2",
						}),
					)
					.resolve(HtmlCommand.Focus, { found: false })
					.resolve(HtmlCommand.Focus, { found: true })
					.expectNone();
				expect(story.model.focusedTabId).toBe("tab-3");
			}),
	);

	it.effect(
		"retargets queued focus when opening a tab changes active selection before focus runs",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(RepositoryShellNoDeps, {});
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.send(RepositoryShellMessage.FocusedTabTrigger({ tabId: "tab-1" }))
					.send(RepositoryShellMessage.ClickedCloseTab({ tabId: "tab-1" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [tabTwo],
								activeTabId: "tab-2",
								revision: 3,
							},
							tabId: "tab-1",
						}),
					)
					.expectExact(HtmlCommand.Focus)
					.keepPending(HtmlCommand.Focus)
					// Open completes before queued focus lands on tab-2, activating tab-3:
					// reconciliation retargets queued focus to tab-3.
					.send(
						RepositoryShellMessage.SucceededOpenTab({
							snapshot: {
								tabs: [tabTwo, tabThree],
								activeTabId: "tab-3",
								revision: 4,
							},
						}),
					)
					.resolve(HtmlCommand.Focus, { found: true })
					.resolve(HtmlCommand.Focus, { found: true })
					.expectNone();
				expect(story.model.activeTabId).toBe("tab-3");
				expect(story.model.focusedTabId).toBe("tab-3");
			}),
	);

	it.effect(
		"retargets queued focus from last-tab fallback to newly opened tab and clears after Open Repository focuses",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(RepositoryShellNoDeps, {});
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: {
								tabs: [tabOne],
								activeTabId: "tab-1",
								revision: 1,
							},
						}),
					)
					.send(RepositoryShellMessage.FocusedTabTrigger({ tabId: "tab-1" }))
					.send(RepositoryShellMessage.ClickedCloseTab({ tabId: "tab-1" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: { ...emptySnapshot, revision: 2 },
							tabId: "tab-1",
						}),
					)
					.expectExact(HtmlCommand.Focus)
					.keepPending(HtmlCommand.Focus)
					// In-flight open settles before focus lands on Open Repository:
					// queued handoff must stay pending and retarget to tab-2.
					.send(
						RepositoryShellMessage.SucceededOpenTab({
							snapshot: {
								tabs: [tabTwo],
								activeTabId: "tab-2",
								revision: 3,
							},
						}),
					)
					// Stale focus landing on Open Repository while retargeting to tab-2
					// must not clear the pending handoff for tab-2.
					.resolve(HtmlCommand.Focus, { found: true })
					.keepPending(HtmlCommand.Focus)
					.send(RepositoryShellMessage.FocusedOpenRepository())
					.resolve(HtmlCommand.Focus, { found: true })
					.expectNone()
					.send(RepositoryShellMessage.FocusedTabTrigger({ tabId: "tab-2" }));
				expect(story.model.focusedTabId).toBe("tab-2");
				expect(story.model.pendingFocusHandoff).toBe(false);

				// Once Open Repository actually settles focus after closing the last tab,
				// a later open must not hijack focus.
				story
					.send(RepositoryShellMessage.ClickedCloseTab({ tabId: "tab-2" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-2",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-2",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: { ...emptySnapshot, revision: 4 },
							tabId: "tab-2",
						}),
					)
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expectNone()
					.send(RepositoryShellMessage.FocusedOpenRepository())
					.send(
						RepositoryShellMessage.SucceededOpenTab({
							snapshot: {
								tabs: [tabThree],
								activeTabId: "tab-3",
								revision: 5,
							},
						}),
					)
					.expectNone();
				expect(story.model.focusedTabId).toBeNull();
				expect(story.model.pendingFocusHandoff).toBe(false);
			}),
	);

	it.effect(
		"does not queue pendingFocusHandoff on no-op tab nav when target tab is already focused",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(RepositoryShellNoDeps, {});
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: {
								tabs: [tabOne],
								activeTabId: "tab-1",
								revision: 1,
							},
						}),
					)
					.send(RepositoryShellMessage.RequestedOpenRepository())
					.expectExact(PickRepositoryFolder.make({}))
					.resolve(
						PickRepositoryFolder,
						RepositoryShellMessage.CompletedPickFolder({
							path: "/Users/dev/two",
						}),
					)
					.expectExact(OpenRepositoryTab.make({ path: "/Users/dev/two" }))
					.keepPending(OpenRepositoryTab)
					.send(RepositoryShellMessage.FocusedTabTrigger({ tabId: "tab-1" }))
					.send(RepositoryShellMessage.PressedTabNav({ direction: "first" }))
					.resolve(
						OpenRepositoryTab,
						RepositoryShellMessage.SucceededOpenTab({
							snapshot: {
								tabs: [tabOne, tabTwo],
								activeTabId: "tab-2",
								revision: 2,
							},
						}),
					)
					.expectNone();
				expect(story.model.pendingFocusHandoff).toBe(false);
				expect(story.model.focusedTabId).toBe("tab-1");
				expect(story.model.activeTabId).toBe("tab-2");
			}),
	);

	it.effect(
		"navigates arrows from the focused tab, keeps non-open errors on open, and clears open errors when a retry opens",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(RepositoryShellNoDeps, {});
				const switchError: CommandError = {
					message: "switch failed",
					output: "switch failed",
					command: null,
					exitCode: 1,
					failureClass: { kind: "Other" },
				};
				const openError: CommandError = {
					message: "open failed",
					output: "open failed",
					command: null,
					exitCode: 1,
					failureClass: { kind: "Other" },
				};
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: {
								tabs: [tabOne],
								activeTabId: "tab-1",
								revision: 1,
							},
						}),
					)
					.send(RepositoryShellMessage.FocusedTabTrigger({ tabId: "tab-1" }))
					// Simulate an open completing (activating tab-2 while focus remains on tab-1)
					// while an unrelated switch error is displayed: the switch error must stay.
					.send(
						RepositoryShellMessage.FailedSetActiveTab({
							error: switchError,
							revision: 1,
						}),
					)
					.send(
						RepositoryShellMessage.SucceededOpenTab({
							snapshot: {
								tabs: [tabOne, tabTwo],
								activeTabId: "tab-2",
								revision: 2,
							},
						}),
					);
				expect(story.model.shellError?.action).toBe("Switch tab");
				expect(story.model.activeTabId).toBe("tab-2");
				expect(story.model.focusedTabId).toBe("tab-1");

				// Pressing ArrowRight from focused tab-1 advances to tab-2 (no wrap to tab-1).
				story
					.send(RepositoryShellMessage.PressedTabNav({ direction: "next" }))
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expectNone()
					.send(RepositoryShellMessage.FocusedTabTrigger({ tabId: "tab-2" }));
				expect(story.model.focusedTabId).toBe("tab-2");

				// An Open repository failure is cleared once a later open succeeds.
				story
					.send(RepositoryShellMessage.FailedOpenTab({ error: openError }))
					.send(
						RepositoryShellMessage.SucceededOpenTab({
							snapshot: {
								tabs: [tabOne, tabTwo, tabThree],
								activeTabId: "tab-3",
								revision: 3,
							},
						}),
					)
					.expectNone();
				expect(story.model.shellError).toBeNull();
			}),
	);

	it.effect(
		"shows Cmd+W shortcut only on the active tab close tooltip and restores focus from a focused close button",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.expect(HtmlLocator.role("button", { name: "Close canopy" }))
					.toHaveAttribute("title", "Close canopy (\u2318W)")
					.expect(HtmlLocator.role("button", { name: "Close notom-platform" }))
					.toHaveAttribute("title", "Close notom-platform")
					.focus(HtmlLocator.role("button", { name: "Close canopy" }))
					.click(HtmlLocator.role("button", { name: "Close canopy" }))
					.expectExact(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
					)
					.resolve(
						CloseRepositoryTab.make({
							tabId: "tab-1",
							activeTabId: null,
							selectionRevision: null,
						}),
						RepositoryShellMessage.SucceededCloseTab({
							snapshot: {
								tabs: [tabTwo],
								activeTabId: "tab-2",
								revision: 3,
							},
							tabId: "tab-1",
						}),
					)
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expectNone();
			}),
	);

	it.effect(
		"mounts GraphView inside the active open repository tab panel and switches it across tabs (AC-001, AC-016)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "fetch" },
					})
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					);

				const panelOne = scene.get(
					HtmlLocator.role("tabpanel", { name: "canopy" }),
				);
				expect(panelOne.attrs?.["data-repository-id"]).toBe("repo-1");
				expect(JSON.stringify(scene.view)).toContain(
					'"key":"repo-1","props":{"repositoryId":"repo-1","repositoryName":"canopy","paradevAvailable":false}',
				);

				scene
					.click(HtmlLocator.role("tab", { name: "notom-platform" }))
					.expectExact(SetActiveTab.make({ tabId: "tab-2", revision: 2 }))
					.resolve(
						SetActiveTab,
						RepositoryShellMessage.SucceededSetActiveTab({
							snapshot: {
								...twoTabsSnapshot,
								activeTabId: "tab-2",
								revision: 3,
							},
							revision: 2,
						}),
					);

				const panelTwo = scene.get(
					HtmlLocator.role("tabpanel", { name: "notom-platform" }),
				);
				expect(panelTwo.attrs?.["data-repository-id"]).toBe("repo-2");
				expect(JSON.stringify(scene.view)).toContain(
					'"key":"repo-2","props":{"repositoryId":"repo-2","repositoryName":"notom-platform","paradevAvailable":false}',
				);
			}),
	);

	it.effect(
		"opens matching worktree in Paradev without altering tabs (AC-052)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: {
								...installedEnv,
								paradev: "/usr/local/bin/paradev",
							},
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.childEmit(
						GraphView,
						"repo-1",
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-1",
							worktree: {
								destination: "paradev",
								name: "wt-paradev",
								path: "/repos/wt-paradev",
								isMissing: false,
								missingReason: null,
							},
						}),
					)
					.expectExact(
						OpenWorktree.make({
							destination: "paradev",
							repositoryId: "repo-1",
							worktreePath: "/repos/wt-paradev",
							activationRevision: 1,
						}),
					)
					.resolve(
						OpenWorktree,
						RepositoryShellMessage.SucceededOpenWorktree({
							activationRevision: 1,
							result: {
								kind: "openedInParadev",
								workspace: {
									id: "ws-paradev",
									worktreePath: "/repos/wt-paradev",
									branch: "feat/wt",
									url: "paradev://v2-workspace/ws-paradev",
								},
							},
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("tab", { name: "canopy" }))
					.toHaveAttribute("aria-selected", "true")
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"switches the working copy in the current Canopy tab (AC-053)",
		() =>
			Effect.gen(function* () {
				const worktreeTab: TabEntry = {
					status: "open",
					id: "tab-1",
					repository: { id: "repo-wt", name: "wt-branch" },
				};
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.childEmit(
						GraphView,
						"repo-1",
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-1",
							worktree: {
								destination: "canopy",
								name: "wt-branch",
								path: "/repos/wt-branch",
								isMissing: false,
								missingReason: null,
							},
						}),
					)
					.expectExact(
						OpenWorktree.make({
							destination: "canopy",
							repositoryId: "repo-1",
							worktreePath: "/repos/wt-branch",
							activationRevision: 1,
						}),
					)
					.resolve(
						OpenWorktree,
						RepositoryShellMessage.SucceededOpenWorktree({
							activationRevision: 1,
							result: {
								kind: "openedInCanopyTab",
								snapshot: {
									tabs: [worktreeTab, tabTwo],
									activeTabId: "tab-1",
									revision: 3,
								},
							},
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("tab", { name: "wt-branch" }))
					.toHaveAttribute("aria-selected", "true")
					.expect(HtmlLocator.role("tab"))
					.toHaveCount(2)
					.expect(Locator.attr("data-repository-id", "repo-wt"))
					.toExist()
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"handles backend missing worktree result without changing tabs (AC-054)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.childEmit(
						GraphView,
						"repo-1",
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-1",
							worktree: {
								destination: "canopy",
								name: "wt-deleted-late",
								path: "/repos/wt-deleted-late",
								isMissing: false,
								missingReason: null,
							},
						}),
					)
					.expectExact(
						OpenWorktree.make({
							destination: "canopy",
							repositoryId: "repo-1",
							worktreePath: "/repos/wt-deleted-late",
							activationRevision: 1,
						}),
					)
					.resolve(
						OpenWorktree,
						RepositoryShellMessage.SucceededOpenWorktree({
							activationRevision: 1,
							result: {
								kind: "missing",
								name: "wt-deleted-late",
								path: "/repos/wt-deleted-late",
								reason: "Worktree folder no longer exists on disk.",
							},
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("status"))
					.toHaveText(/The worktree folder "wt-deleted-late" no longer exists/u)
					.expect(HtmlLocator.role("tab", { name: "canopy" }))
					.toHaveAttribute("aria-selected", "true");
			}),
	);

	it.effect(
		"explains missing worktrees without calling backend or opening a tab (AC-054)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.childEmit(
						GraphView,
						"repo-1",
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-1",
							worktree: {
								destination: "canopy",
								name: "wt-gone",
								path: "/repos/wt-gone",
								isMissing: true,
								missingReason: "gitdir file points to non-existent location",
							},
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("status"))
					.toHaveText(/The worktree folder "wt-gone" no longer exists/u)
					.expect(HtmlLocator.role("tab", { name: "canopy" }))
					.toHaveAttribute("aria-selected", "true")
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expect(HtmlLocator.role("status"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"explains an earlier Paradev failure and keeps a newer missing-worktree notice (AC-052)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.childEmit(
						GraphView,
						"repo-1",
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-1",
							worktree: {
								destination: "paradev",
								name: "wt-slow",
								path: "/repos/wt-slow",
								isMissing: false,
								missingReason: null,
							},
						}),
					)
					.expectExact(
						OpenWorktree.make({
							destination: "paradev",
							repositoryId: "repo-1",
							worktreePath: "/repos/wt-slow",
							activationRevision: 1,
						}),
					)
					.keepPending(OpenWorktree)
					.childEmit(
						GraphView,
						"repo-1",
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-1",
							worktree: {
								destination: "canopy",
								name: "wt-gone-newer",
								path: "/repos/wt-gone-newer",
								isMissing: true,
								missingReason: "gitdir missing",
							},
						}),
					)
					.expect(HtmlLocator.role("status"))
					.toHaveText(/The worktree folder "wt-gone-newer" no longer exists/u)
					.resolve(
						OpenWorktree,
						RepositoryShellMessage.FailedOpenWorktree({
							destination: "paradev",
							activationRevision: 1,
							error: {
								message: "No Paradev workspace",
								output: "",
								command: null,
								exitCode: null,
								failureClass: { kind: "Other" },
							},
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("status"))
					.toHaveText(/The worktree folder "wt-gone-newer" no longer exists/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/No Paradev workspace/u);
			}),
	);

	it.effect(
		"explains a Paradev failure after a newer Canopy switch starts (AC-052)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.childEmit(
						GraphView,
						"repo-1",
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-1",
							worktree: {
								destination: "paradev",
								name: "wt-slow",
								path: "/repos/wt-slow",
								isMissing: false,
								missingReason: null,
							},
						}),
					)
					.expectExact(
						OpenWorktree.make({
							destination: "paradev",
							repositoryId: "repo-1",
							worktreePath: "/repos/wt-slow",
							activationRevision: 1,
						}),
					)
					.keepPending(OpenWorktree)
					.childEmit(
						GraphView,
						"repo-1",
						GraphViewEvents.WorktreeActivated({
							repositoryId: "repo-1",
							worktree: {
								destination: "canopy",
								name: "wt-next",
								path: "/repos/wt-next",
								isMissing: false,
								missingReason: null,
							},
						}),
					)
					.expectHas(
						OpenWorktree.make({
							destination: "canopy",
							repositoryId: "repo-1",
							worktreePath: "/repos/wt-next",
							activationRevision: 2,
						}),
					)
					// The newer Canopy switch is still pending when Paradev fails.
					.resolve(
						OpenWorktree.make({
							destination: "paradev",
							repositoryId: "repo-1",
							worktreePath: "/repos/wt-slow",
							activationRevision: 1,
						}),
						RepositoryShellMessage.FailedOpenWorktree({
							destination: "paradev",
							activationRevision: 1,
							error: {
								message: "No Paradev workspace",
								output: "",
								command: null,
								exitCode: null,
								failureClass: { kind: "Other" },
							},
						}),
					)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/No Paradev workspace/u)
					.resolve(
						OpenWorktree,
						RepositoryShellMessage.FailedOpenWorktree({
							destination: "canopy",
							activationRevision: 2,
							error: {
								message: "Switch refused",
								output: "",
								command: null,
								exitCode: null,
								failureClass: { kind: "Other" },
							},
						}),
					)
					.expectNone();
			}),
	);

	it.effect(
		"triggers manual fetch from toolbar, disables Fetch during mutations (AC-038, AC-071), and stays enabled during background auto-fetch (AC-080)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					);

				const fetchBtn = HtmlLocator.role("button", { name: "Fetch" });
				scene.expect(fetchBtn).toBeDisabled(false);

				// Background auto-fetch keeps Fetch enabled (D20 / AC-080).
				scene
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
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expect(fetchBtn)
					.toBeDisabled(false)
					.click(fetchBtn)
					.expectExact(FetchAllRemotes)
					.expect(HtmlLocator.role("button", { name: "Fetching\u2026" }))
					.toBeDisabled()
					.resolve(FetchAllRemotes, { command: "git fetch --all --prune" })
					.expectNone()
					.expect(fetchBtn)
					.toBeDisabled(false);

				// Running a user commit disables Fetch (AC-071).
				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(fetchBtn)
					.toBeDisabled()
					.expect(HtmlLocator.role("status"))
					.toHaveText(/Running commit/u);
			}),
	);

	it.effect(
		"shows git's message and equivalent terminal command on failed manual fetch without waiting for input (AC-046)",
		() =>
			Effect.gen(function* () {
				const fetchError: CommandError = {
					message: "fatal: Could not read from remote repository.",
					output: "fatal: Could not read from remote repository.",
					command: "git fetch --all --prune",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.click(HtmlLocator.role("button", { name: "Fetch" }))
					.expectExact(FetchAllRemotes)
					.fail(FetchAllRemotes, fetchError)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Fetch failed/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Could not read from remote repository/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Run in terminal: git fetch --all --prune/u)
					.click(HtmlLocator.role("button", { name: "Retry" }))
					.expectExact(FetchAllRemotes)
					.expect(HtmlLocator.role("button", { name: "Fetching\u2026" }))
					.toBeDisabled()
					.resolve(FetchAllRemotes, { command: "git fetch --all --prune" })
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"shows non-blocking tab indicator on auto-fetch failure with no dialog and expandable details (AC-040)",
		() =>
			Effect.gen(function* () {
				const autoError: CommandError = {
					message: "ssh: Could not resolve hostname github.com",
					output: "ssh: Could not resolve hostname github.com",
					command: "git fetch --all --prune",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "failed", error: autoError },
								lastTrigger: "autoFetch",
								pullTarget: null,
								statusRevision: 3,
								triggerRevision: 2,
								pullTargetRevision: 0,
								pushTarget: null,
								pushTargetRevision: 0,
							},
						},
					})
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.expect(HtmlLocator.role("dialog"))
					.toBeAbsent()
					.expect(Locator.attr("data-auto-fetch-error", "true"))
					.toHaveAttribute("title", /Could not resolve hostname github\.com/u)
					.click(Locator.attr("data-auto-fetch-error", "true"))
					.expectNone()
					.expect(HtmlLocator.role("dialog"))
					.toBeAbsent()
					.expect(HtmlLocator.role("status"))
					.toHaveText(/Automatic fetch failed for canopy/u)
					.expect(HtmlLocator.role("status"))
					.toHaveText(/Could not resolve hostname github\.com/u)
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expectNone()
					.expect(HtmlLocator.role("status"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"enables Pull only when current branch has upstream, handles divergent pull strategy choice, and respects operation gate (AC-041, AC-042, AC-087, AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					);

				const pullBtn = HtmlLocator.role("button", { name: "Pull" });
				const fetchBtn = HtmlLocator.role("button", { name: "Fetch" });
				scene.expect(pullBtn).toBeDisabled(true);

				// Branch without upstream keeps Pull disabled.
				scene
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "tabOpen",
								pullTarget: { kind: "noUpstream", branch: "topic" },
								statusRevision: 1,
								triggerRevision: 1,
								pullTargetRevision: 1,
								pushTarget: null,
								pushTargetRevision: 0,
							},
						},
					})
					.expect(pullBtn)
					.toBeDisabled(true);

				// Branch with upstream enables Pull and runs default pull.
				scene
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "tabOpen",
								pullTarget: {
									kind: "available",
									branch: "main",
									upstream: "origin/main",
								},
								statusRevision: 1,
								triggerRevision: 1,
								pullTargetRevision: 2,
								pushTarget: null,
								pushTargetRevision: 0,
							},
						},
					})
					.expect(pullBtn)
					.toBeDisabled(false)
					.click(pullBtn)
					.expectExact(PullCurrentBranch)
					.expect(HtmlLocator.role("button", { name: "Pulling\u2026" }))
					.toBeDisabled()
					.expect(fetchBtn)
					.toBeDisabled()
					.resolve(PullCurrentBranch, {
						branch: "main",
						upstream: "origin/main",
						command: "git pull",
						strategy: "default",
						stoppedWithConflicts: false,
						operation: "none",
					})
					.expectNone();

				// Divergent pull without strategy opens PullStrategyDialog with no error alert.
				const divergentError: CommandError = {
					message:
						"Branch `main` and upstream `origin/main` have diverged (1 local, 2 upstream) and no pull strategy is configured.",
					output: "",
					command: "git pull",
					exitCode: null,
					failureClass: {
						kind: "DivergentPullWithoutStrategy",
						branch: "main",
						branchIdentity: "6d61696e",
						upstream: "origin/main",
						upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						ahead: 1,
						behind: 2,
					},
				};
				const dialogKey =
					"pull-strategy-repo-1-6d61696e-6f726967696e:726566732f68656164732f6d61696e-1-2";
				scene
					.click(pullBtn)
					.expectExact(PullCurrentBranch)
					.fail(PullCurrentBranch, divergentError)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();

				// While another operation holds the tab lock, Pull is disabled and SelectedPullStrategy is gated (AC-071).
				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(pullBtn)
					.toBeDisabled(true)
					.childEmit(
						PullStrategyDialog,
						dialogKey,
						PullStrategyDialogEvents.SelectedStrategy({
							strategy: "rebase",
							branchIdentity: "6d61696e",
							upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						}),
					)
					.expectNone()
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(pullBtn)
					.toBeDisabled(false)
					.childEmit(
						PullStrategyDialog,
						dialogKey,
						PullStrategyDialogEvents.SelectedStrategy({
							strategy: "rebase",
							branchIdentity: "6d61696e",
							upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						}),
					)
					.expectExact(PullCurrentBranch)
					.expect(HtmlLocator.role("button", { name: "Pulling\u2026" }))
					.toBeDisabled()
					.resolve(PullCurrentBranch, {
						branch: "main",
						upstream: "origin/main",
						command: "git pull --rebase",
						strategy: "rebase",
						stoppedWithConflicts: false,
						operation: "none",
					})
					.expectNone();

				// Retrying a failed strategy pull preserves the bound branch/upstream identities.
				const guardError: CommandError = {
					message: "Checked-out branch changed before pull started.",
					output: "Checked-out branch changed before pull started.",
					command: null,
					exitCode: null,
					failureClass: { kind: "Other" },
				};
				expect(
					applyPullFailure(
						{
							syncErrorsByRepository: {},
							divergentPullByRepository: {},
							pushRemotePickerByRepository: {},
							pushRejectedByRepository: {},
							pendingSyncByRepository: { "repo-1": "pull" },
							expandedAutoFetchErrorRepositoryId: null,
						},
						"repo-1",
						"rebase",
						"6d61696e",
						"6f726967696e:726566732f68656164732f6d61696e",
						null,
						guardError,
					).syncErrorsByRepository["repo-1"],
				).toMatchObject({
					action: "Pull with rebase",
					strategy: "rebase",
					expectedBranchIdentity: "6d61696e",
					expectedUpstreamIdentity:
						"6f726967696e:726566732f68656164732f6d61696e",
				});

				scene
					.click(pullBtn)
					.expectExact(PullCurrentBranch)
					.fail(PullCurrentBranch, divergentError)
					.expectNone()
					.childEmit(
						PullStrategyDialog,
						dialogKey,
						PullStrategyDialogEvents.SelectedStrategy({
							strategy: "rebase",
							branchIdentity: "6d61696e",
							upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						}),
					)
					.expectExact(PullCurrentBranch)
					.fail(PullCurrentBranch, guardError)
					.expectNone()
					.click(HtmlLocator.role("button", { name: "Retry" }))
					.expectExact(PullCurrentBranch)
					.fail(PullCurrentBranch, guardError)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Pull with rebase failed/u)
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expectNone();

				// Verify Pull with merge and Cancel closing dialog.
				scene
					.click(pullBtn)
					.expectExact(PullCurrentBranch)
					.fail(PullCurrentBranch, divergentError)
					.expectNone()
					.childEmit(
						PullStrategyDialog,
						dialogKey,
						PullStrategyDialogEvents.Closed(),
					)
					.expectNone();

				scene
					.click(pullBtn)
					.expectExact(PullCurrentBranch)
					.fail(PullCurrentBranch, divergentError)
					.expectNone()
					.childEmit(
						PullStrategyDialog,
						dialogKey,
						PullStrategyDialogEvents.SelectedStrategy({
							strategy: "merge",
							branchIdentity: "6d61696e",
							upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						}),
					)
					.expectExact(PullCurrentBranch)
					.resolve(PullCurrentBranch, {
						branch: "main",
						upstream: "origin/main",
						command: "git pull --no-rebase",
						strategy: "merge",
						stoppedWithConflicts: false,
						operation: "none",
					})
					.expectNone();
			}),
	);

	it.effect(
		"shows git's message and equivalent terminal command on failed pull without auto-retrying (AC-046, AC-093)",
		() =>
			Effect.gen(function* () {
				const pullError: CommandError = {
					message: "fatal: 'origin' does not appear to be a git repository",
					output: "fatal: 'origin' does not appear to be a git repository",
					command: "git pull",
					exitCode: 1,
					failureClass: { kind: "Other" },
				};
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "tabOpen",
								pullTarget: {
									kind: "available",
									branch: "main",
									upstream: "origin/main",
								},
								statusRevision: 1,
								triggerRevision: 1,
								pullTargetRevision: 1,
								pushTarget: null,
								pushTargetRevision: 0,
							},
						},
					})
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.click(HtmlLocator.role("button", { name: "Pull" }))
					.expectExact(PullCurrentBranch)
					.fail(PullCurrentBranch, pullError)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Pull failed/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/does not appear to be a git repository/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Run in terminal: git pull/u)
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"shows non-blocking pull-request unavailable notice with fix command per tab, dismisses it, and re-surfaces on newer revision (AC-049)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, {
						byRepository: {
							"repo-1": {
								result: {
									status: "unavailable",
									reason: "ghLoggedOut",
									message: "GitHub CLI (gh) is not logged in to github.com.",
									fixCommand: "gh auth login",
									details: "not logged in",
								},
								requestedRevision: 1,
								appliedRevision: 1,
							},
							"repo-2": {
								result: { status: "noGitHubRemote" },
								requestedRevision: 1,
								appliedRevision: 1,
							},
						},
					})
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					)
					.expect(Locator.attr("data-pr-unavailable-reason", "ghLoggedOut"))
					.toHaveText(/gh auth login/u)
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expectNone()
					.expect(Locator.attr("data-pr-unavailable-reason", "ghLoggedOut"))
					.toBeAbsent()
					// Newer lookup revision still failing re-surfaces the notice.
					.shared(PullRequestStateKey, {
						byRepository: {
							"repo-1": {
								result: {
									status: "unavailable",
									reason: "ghFailed",
									message: "GitHub pull request lookup failed.",
									fixCommand: "gh auth status",
									details: "HTTP 502",
								},
								requestedRevision: 2,
								appliedRevision: 2,
							},
							"repo-2": {
								result: { status: "noGitHubRemote" },
								requestedRevision: 1,
								appliedRevision: 1,
							},
						},
					})
					.expect(Locator.attr("data-pr-unavailable-reason", "ghFailed"))
					.toHaveText(/gh auth status/u)
					// Switching to tab 2 (noGitHubRemote) hides the notice for that tab.
					.click(HtmlLocator.role("tab", { name: "notom-platform" }))
					.expectExact(SetActiveTab.make({ tabId: "tab-2", revision: 2 }))
					.resolve(
						SetActiveTab,
						RepositoryShellMessage.SucceededSetActiveTab({
							snapshot: {
								...twoTabsSnapshot,
								activeTabId: "tab-2",
								revision: 3,
							},
							revision: 2,
						}),
					)
					.expect(Locator.attr("data-pr-unavailable-reason", "ghFailed"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"pushes to upstream or single remote, opens remote picker for multiple remotes, disables Push with no remote, and handles operation gate (AC-043, AC-044, AC-074, AC-075, AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, EMPTY_SYNC_STATE)
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					);

				const pushBtn = HtmlLocator.role("button", { name: "Push" });
				const fetchBtn = HtmlLocator.role("button", { name: "Fetch" });
				scene.expect(pushBtn).toBeDisabled(true);

				// No remote disables Push and states why (AC-075).
				scene
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "tabOpen",
								pullTarget: { kind: "noUpstream", branch: "main" },
								pushTarget: { kind: "noRemote" },
								statusRevision: 1,
								triggerRevision: 1,
								pullTargetRevision: 1,
								pushTargetRevision: 1,
							},
						},
					})
					.expect(pushBtn)
					.toBeDisabled(true)
					.expect(Locator.attr("data-reason", "push-no-remote"))
					.toHaveText("No remote configured");

				// Single remote pushes with default mode (AC-044).
				scene
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "tabOpen",
								pullTarget: { kind: "noUpstream", branch: "feat/one" },
								pushTarget: {
									kind: "singleRemote",
									branch: "feat/one",
									branchIdentity: "666561742f6f6e65",
									remote: "origin",
									remoteIdentity: "6f726967696e",
								},
								statusRevision: 1,
								triggerRevision: 1,
								pullTargetRevision: 1,
								pushTargetRevision: 2,
							},
						},
					})
					.expect(pushBtn)
					.toBeDisabled(false)
					.click(pushBtn)
					.expectExact(PushCurrentBranch)
					.expect(HtmlLocator.role("button", { name: "Pushing\u2026" }))
					.toBeDisabled()
					.expect(fetchBtn)
					.toBeDisabled()
					.resolve(PushCurrentBranch, {
						branch: "feat/one",
						remote: "origin",
						upstream: "origin/feat/one",
						command:
							"git push --set-upstream -- origin refs/heads/feat/one:refs/heads/feat/one",
						setUpstream: true,
						forcedWithLease: false,
					})
					.expectNone();

				// Upstream branch pushes with default mode (AC-043) and is disabled while commit runs (AC-071).
				scene
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "tabOpen",
								pullTarget: {
									kind: "available",
									branch: "main",
									upstream: "origin/main",
								},
								pushTarget: {
									kind: "upstream",
									branch: "main",
									branchIdentity: "6d61696e",
									remote: "origin",
									upstream: "origin/main",
									upstreamIdentity:
										"6f726967696e:726566732f68656164732f6d61696e",
								},
								statusRevision: 1,
								triggerRevision: 1,
								pullTargetRevision: 2,
								pushTargetRevision: 3,
							},
						},
					})
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(pushBtn)
					.toBeDisabled(true)
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(pushBtn)
					.toBeDisabled(false)
					.click(pushBtn)
					.expectExact(PushCurrentBranch)
					.resolve(PushCurrentBranch, {
						branch: "main",
						remote: "origin",
						upstream: "origin/main",
						command: "git push -- origin refs/heads/main:refs/heads/main",
						setUpstream: false,
						forcedWithLease: false,
					})
					.expectNone();

				// Multiple remotes opens remote picker with origin preselected and pushes SetUpstream (AC-074).
				const pickerKey =
					"push-remote-repo-1-666561742f6d756c7469-6f726967696e-666f726b,6f726967696e";
				scene
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "tabOpen",
								pullTarget: { kind: "noUpstream", branch: "feat/multi" },
								pushTarget: {
									kind: "multipleRemotes",
									branch: "feat/multi",
									branchIdentity: "666561742f6d756c7469",
									remotes: [
										{ name: "fork", identity: "666f726b" },
										{ name: "origin", identity: "6f726967696e" },
									],
									defaultRemoteIdentity: "6f726967696e",
								},
								statusRevision: 1,
								triggerRevision: 1,
								pullTargetRevision: 2,
								pushTargetRevision: 4,
							},
						},
					})
					.click(pushBtn)
					.expectNone()
					.childEmit(
						PushRemoteDialog,
						pickerKey,
						PushRemoteDialogEvents.ConfirmedRemote({
							remoteIdentity: "6f726967696e",
							branchIdentity: "666561742f6d756c7469",
						}),
					)
					.expectExact(PushCurrentBranch)
					.resolve(PushCurrentBranch, {
						branch: "feat/multi",
						remote: "origin",
						upstream: "origin/feat/multi",
						command:
							"git push --set-upstream -- origin refs/heads/feat/multi:refs/heads/feat/multi",
						setUpstream: true,
						forcedWithLease: false,
					})
					.expectNone();
			}),
	);

	it.effect(
		"handles rejected push by offering Pull or confirmed Force push with lease, and shows failure command without auto-retrying (AC-045, AC-084, AC-046, AC-093)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "tabOpen",
								pullTarget: {
									kind: "available",
									branch: "main",
									upstream: "origin/main",
								},
								pushTarget: {
									kind: "upstream",
									branch: "main",
									branchIdentity: "6d61696e",
									remote: "origin",
									upstream: "origin/main",
									upstreamIdentity:
										"6f726967696e:726566732f68656164732f6d61696e",
								},
								statusRevision: 1,
								triggerRevision: 1,
								pullTargetRevision: 1,
								pushTargetRevision: 1,
							},
						},
					})
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					);

				const pushBtn = HtmlLocator.role("button", { name: "Push" });
				const rejectedRemoteAheadError: CommandError = {
					message:
						"Push of `main` to `origin` (`origin/main`) was rejected (0 local, 2 remote).",
					output:
						"!\trefs/heads/main:refs/heads/main\t[rejected] (fetch first)",
					command: "git push -- origin refs/heads/main:refs/heads/main",
					exitCode: 1,
					failureClass: {
						kind: "PushRejected",
						branch: "main",
						branchIdentity: "6d61696e",
						expectedLocalOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
						remote: "origin",
						remoteIdentity: "6f726967696e",
						expectedPushEndpointIdentity: "2f746d702f6f726967696e2e676974",
						upstream: "origin/main",
						upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						dstRefIdentity: "726566732f68656164732f6d61696e",
						expectedRemoteOid: "1111111111111111111111111111111111111111",
						ahead: 0,
						behind: 2,
						canPull: true,
						canForceWithLease: false,
						setUpstream: false,
					},
				};
				const rejectedDialogKey =
					"push-rejected-repo-1-6d61696e-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-6f726967696e-2f746d702f6f726967696e2e676974-1111111111111111111111111111111111111111";

				// Remote ahead only -> Pull offered -> clicking Pull can even open PullStrategyDialog if divergent!
				const divergentError: CommandError = {
					message: "Diverged",
					output: "",
					command: "git pull",
					exitCode: null,
					failureClass: {
						kind: "DivergentPullWithoutStrategy",
						branch: "main",
						branchIdentity: "6d61696e",
						upstream: "origin/main",
						upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						ahead: 1,
						behind: 2,
					},
				};
				scene
					.click(pushBtn)
					.expectExact(PushCurrentBranch)
					.fail(PushCurrentBranch, rejectedRemoteAheadError)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent()
					.childEmit(
						PushRejectedDialog,
						rejectedDialogKey,
						PushRejectedDialogEvents.RequestedPull({
							branchIdentity: "6d61696e",
							upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
							remoteIdentity: "6f726967696e",
							dstRefIdentity: "726566732f68656164732f6d61696e",
							setUpstream: false,
						}),
					)
					.expectExact(PullCurrentBranch)
					.fail(PullCurrentBranch, divergentError)
					.expectNone()
					.childEmit(
						PullStrategyDialog,
						"pull-strategy-repo-1-6d61696e-6f726967696e:726566732f68656164732f6d61696e-1-2",
						PullStrategyDialogEvents.Closed(),
					)
					.expectNone();

				// Both sides ahead -> Force push with lease confirmation -> stale lease error shows git output + command with NO Retry button.
				const rejectedDivergedError: CommandError = {
					message:
						"Push of `main` to `origin` (`origin/main`) was rejected (1 local, 2 remote).",
					output:
						"!\trefs/heads/main:refs/heads/main\t[rejected] (non-fast-forward)",
					command: "git push -- origin refs/heads/main:refs/heads/main",
					exitCode: 1,
					failureClass: {
						kind: "PushRejected",
						branch: "main",
						branchIdentity: "6d61696e",
						expectedLocalOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
						remote: "origin",
						remoteIdentity: "6f726967696e",
						expectedPushEndpointIdentity: "2f746d702f6f726967696e2e676974",
						upstream: "origin/main",
						upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
						dstRefIdentity: "726566732f68656164732f6d61696e",
						expectedRemoteOid: "2222222222222222222222222222222222222222",
						ahead: 1,
						behind: 2,
						canPull: true,
						canForceWithLease: true,
						setUpstream: false,
					},
				};
				const divergedDialogKey =
					"push-rejected-repo-1-6d61696e-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-6f726967696e-2f746d702f6f726967696e2e676974-2222222222222222222222222222222222222222";
				const staleLeaseError: CommandError = {
					message: "! [rejected] main -> main (stale info)",
					output: "! [rejected] main -> main (stale info)",
					command:
						"git push --force-with-lease=refs/heads/main:2222222222222222222222222222222222222222 -- origin refs/heads/main:refs/heads/main",
					exitCode: 1,
					failureClass: { kind: "Other" },
				};
				scene
					.click(pushBtn)
					.expectExact(PushCurrentBranch)
					.fail(PushCurrentBranch, rejectedDivergedError)
					.expectNone()
					.childEmit(
						PushRejectedDialog,
						divergedDialogKey,
						PushRejectedDialogEvents.ConfirmedForceWithLease({
							branchIdentity: "6d61696e",
							expectedLocalOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
							remoteIdentity: "6f726967696e",
							expectedPushEndpointIdentity: "2f746d702f6f726967696e2e676974",
							dstRefIdentity: "726566732f68656164732f6d61696e",
							expectedRemoteOid: "2222222222222222222222222222222222222222",
							setUpstream: false,
						}),
					)
					.expectExact(PushCurrentBranch)
					.fail(PushCurrentBranch, staleLeaseError)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Force push with lease failed/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/stale info/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Run in terminal: git push --force-with-lease=/u)
					.expect(HtmlLocator.role("button", { name: "Retry" }))
					.toBeAbsent()
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expectNone();

				// Ordinary push failure shows git output, equivalent terminal command, and Retry without auto-retrying (AC-046, AC-093).
				const networkError: CommandError = {
					message: "fatal: could not read Username",
					output: "fatal: could not read Username",
					command: "git push -- origin refs/heads/main:refs/heads/main",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				scene
					.click(pushBtn)
					.expectExact(PushCurrentBranch)
					.fail(PushCurrentBranch, networkError)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Push failed/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/could not read Username/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Run in terminal: git push -- origin/u)
					.click(HtmlLocator.role("button", { name: "Retry" }))
					.expectExact(PushCurrentBranch)
					.resolve(PushCurrentBranch, {
						branch: "main",
						remote: "origin",
						upstream: "origin/main",
						command: "git push -- origin refs/heads/main:refs/heads/main",
						setUpstream: false,
						forcedWithLease: false,
					})
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"offers explicit-target Pull when a first push without an upstream is rejected",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(RepositoryShellNoDeps, {});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.shared(SyncStateKey, {
						byRepository: {
							"repo-1": {
								autoFetch: { state: "idle" },
								lastTrigger: "tabOpen",
								pullTarget: {
									kind: "noUpstream",
									branch: "topic",
								},
								pushTarget: {
									kind: "singleRemote",
									branch: "topic",
									branchIdentity: "746f706963",
									remote: "origin",
									remoteIdentity: "6f726967696e",
								},
								statusRevision: 1,
								triggerRevision: 1,
								pullTargetRevision: 1,
								pushTargetRevision: 1,
							},
						},
					})
					.shared(PullRequestStateKey, EMPTY_PULL_REQUEST_STATE)
					.expectExact(LoadEnvironment.make({}))
					.resolve(
						LoadEnvironment,
						RepositoryShellMessage.SucceededLoadEnvironment({
							executables: installedEnv,
						}),
					)
					.expectExact(RestoreTabs.make({}))
					.resolve(
						RestoreTabs,
						RepositoryShellMessage.SucceededRestoreTabs({
							snapshot: twoTabsSnapshot,
						}),
					);

				const pushBtn = HtmlLocator.role("button", { name: "Push" });
				const rejectedFirstPushError: CommandError = {
					message:
						"Push of `topic` to `origin` (`origin/topic`) was rejected (1 local, 1 remote).",
					output:
						"!\trefs/heads/topic:refs/heads/topic\t[rejected] (non-fast-forward)",
					command:
						"git push --set-upstream -- origin refs/heads/topic:refs/heads/topic",
					exitCode: 1,
					failureClass: {
						kind: "PushRejected",
						branch: "topic",
						branchIdentity: "746f706963",
						expectedLocalOid: "cccccccccccccccccccccccccccccccccccccccc",
						remote: "origin",
						remoteIdentity: "6f726967696e",
						expectedPushEndpointIdentity: "2f746d702f6f726967696e2e676974",
						upstream: "origin/topic",
						upstreamIdentity: null,
						dstRefIdentity: "726566732f68656164732f746f706963",
						expectedRemoteOid: "dddddddddddddddddddddddddddddddddddddddd",
						ahead: 1,
						behind: 1,
						canPull: true,
						canForceWithLease: true,
						setUpstream: true,
					},
				};
				const firstPushDialogKey =
					"push-rejected-repo-1-746f706963-cccccccccccccccccccccccccccccccccccccccc-6f726967696e-2f746d702f6f726967696e2e676974-dddddddddddddddddddddddddddddddddddddddd";
				const divergentError: CommandError = {
					message: "Diverged",
					output: "",
					command: "git pull -- origin refs/heads/topic",
					exitCode: null,
					failureClass: {
						kind: "DivergentPullWithoutStrategy",
						branch: "topic",
						branchIdentity: "746f706963",
						upstream: "origin/topic",
						upstreamIdentity: "6f726967696e:726566732f68656164732f746f706963",
						ahead: 1,
						behind: 1,
					},
				};

				scene
					.click(pushBtn)
					.expectExact(PushCurrentBranch)
					.fail(PushCurrentBranch, rejectedFirstPushError)
					.expectNone()
					.childEmit(
						PushRejectedDialog,
						firstPushDialogKey,
						PushRejectedDialogEvents.RequestedPull({
							branchIdentity: "746f706963",
							upstreamIdentity: null,
							remoteIdentity: "6f726967696e",
							dstRefIdentity: "726566732f68656164732f746f706963",
							setUpstream: true,
						}),
					)
					.expectExact(PullCurrentBranch)
					.fail(PullCurrentBranch, divergentError)
					.expectNone()
					.childEmit(
						PullStrategyDialog,
						"pull-strategy-repo-1-746f706963-6f726967696e:726566732f68656164732f746f706963-1-1",
						PullStrategyDialogEvents.SelectedStrategy({
							strategy: "rebase",
							branchIdentity: "746f706963",
							upstreamIdentity: "6f726967696e:726566732f68656164732f746f706963",
						}),
					)
					.expectExact(PullCurrentBranch)
					.resolve(PullCurrentBranch, {
						branch: "topic",
						upstream: "origin/topic",
						command: "git pull --rebase -- origin refs/heads/topic",
						strategy: "rebase",
						stoppedWithConflicts: false,
						operation: "none",
					})
					.expectNone();
			}),
	);
});
