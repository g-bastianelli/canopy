import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import type {
	CommandError,
	WorkingCopyEntry,
	WorkingCopyStatus,
} from "../ipc/bindings";
import { CommitForm } from "./commit-form";
import { CommitFormEvents } from "./commit-form-model";
import { workingCopyEntryKey } from "./working-copy-node";
import {
	DiscardUnstagedChanges,
	WorkingCopyPanelNoDeps,
} from "./working-copy-panel";
import {
	WORKING_COPY_SECTION_PAGE_SIZE,
	WorkingCopyPanelEvents,
	WorkingCopyPanelMessage,
} from "./working-copy-panel-model";

function makeEntry(
	path: string,
	side: WorkingCopyEntry["side"],
	changeType: WorkingCopyEntry["changeType"],
	overrides: Partial<WorkingCopyEntry> = {},
): WorkingCopyEntry {
	return {
		path,
		oldPath: null,
		pathBytes: Array.from(new TextEncoder().encode(path)),
		oldPathBytes: null,
		changeType,
		side,
		conflicted: changeType === "conflicted",
		...overrides,
	};
}

describe("WorkingCopyPanel Scene", () => {
	it.effect(
		"lists unstaged (including untracked and conflicted) and staged files separately with their change types (AC-018)",
		() =>
			Effect.gen(function* () {
				const status: WorkingCopyStatus = {
					entries: [
						makeEntry("src/modified.ts", "unstaged", "modified"),
						makeEntry("notes/todo.md", "unstaged", "untracked"),
						makeEntry("conflict.txt", "unstaged", "conflicted"),
						makeEntry("src/new.ts", "staged", "added"),
						makeEntry("src/renamed.ts", "staged", "renamed", {
							oldPath: "src/old.ts",
						}),
					],
					changedFileCount: 5,
					operation: "merge",
				};

				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: "1111111111111111111111111111111111111111",
					status,
					selectedEntryKey: null,
				});

				const unstagedSection = Locator.attr("data-section", "unstaged");
				const stagedSection = Locator.attr("data-section", "staged");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(Locator.text("5 changed files"))
					.toExist()
					.expect(
						Locator.inside(unstagedSection, Locator.text("Unstaged files")),
					)
					.toExist()
					.expect(Locator.inside(unstagedSection, Locator.text("modified.ts")))
					.toExist()
					.expect(Locator.inside(unstagedSection, Locator.text("Modified")))
					.toExist()
					.expect(Locator.inside(unstagedSection, Locator.text("todo.md")))
					.toExist()
					.expect(Locator.inside(unstagedSection, Locator.text("Untracked")))
					.toExist()
					.expect(Locator.inside(unstagedSection, Locator.text("conflict.txt")))
					.toExist()
					.expect(Locator.inside(unstagedSection, Locator.text("Conflicted")))
					.toExist()
					.expect(Locator.inside(stagedSection, Locator.text("Staged files")))
					.toExist()
					.expect(Locator.inside(stagedSection, Locator.text("new.ts")))
					.toExist()
					.expect(Locator.inside(stagedSection, Locator.text("Added")))
					.toExist()
					.expect(Locator.inside(stagedSection, Locator.text("old.ts")))
					.toExist()
					.expect(Locator.inside(stagedSection, Locator.text("renamed.ts")))
					.toExist()
					.expect(Locator.inside(stagedSection, Locator.text("Renamed")))
					.toExist();
			}),
	);

	it.effect(
		"emits SelectedEntry on click and reflects controlled selectedEntryKey",
		() =>
			Effect.gen(function* () {
				const entryA = makeEntry("src/a.ts", "unstaged", "modified");
				const entryB = makeEntry("src/b.ts", "staged", "added");
				const initialStatus: WorkingCopyStatus = {
					entries: [entryA, entryB],
					changedFileCount: 2,
					operation: "none",
				};
				const keyA = workingCopyEntryKey(entryA);

				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: "1111111111111111111111111111111111111111",
					status: initialStatus,
					selectedEntryKey: null,
				});

				const fileA = Locator.attr("data-file-path", "src/a.ts");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.click(fileA)
					.emitted(WorkingCopyPanelEvents.SelectedEntry({ entryKey: keyA }))
					.props({
						repositoryId: "repo-1",
						headCommitHash: "1111111111111111111111111111111111111111",
						status: initialStatus,
						selectedEntryKey: keyA,
					})
					.expect(fileA)
					.toHaveAttribute("aria-pressed", "true")
					.props({
						repositoryId: "repo-1",
						headCommitHash: "1111111111111111111111111111111111111111",
						status: initialStatus,
						selectedEntryKey: null,
					})
					.expect(fileA)
					.toHaveAttribute("aria-pressed", "false");
			}),
	);

	it.effect(
		"bounds rendered items for large change lists and loads more on demand",
		() =>
			Effect.gen(function* () {
				const total = WORKING_COPY_SECTION_PAGE_SIZE + 50;
				const entries = Array.from({ length: total }, (_, idx) =>
					makeEntry(
						`file-${String(idx).padStart(4, "0")}.ts`,
						"unstaged",
						"untracked",
					),
				);

				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: "1111111111111111111111111111111111111111",
					status: {
						entries,
						changedFileCount: total,
						operation: "none",
					},
					selectedEntryKey: null,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(Locator.attr("data-file-path", "file-0000.ts"))
					.toExist()
					.expect(
						Locator.attr(
							"data-file-path",
							`file-${String(WORKING_COPY_SECTION_PAGE_SIZE).padStart(4, "0")}.ts`,
						),
					)
					.toBeAbsent()
					.expect(
						HtmlLocator.role("button", { name: "Show more (50 remaining)" }),
					)
					.toExist()
					.click(
						HtmlLocator.role("button", { name: "Show more (50 remaining)" }),
					)
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(
						Locator.attr(
							"data-file-path",
							`file-${String(total - 1).padStart(4, "0")}.ts`,
						),
					)
					.toExist()
					.expect(
						HtmlLocator.role("button", { name: "Show more (50 remaining)" }),
					)
					.toBeAbsent();
			}),
	);

	it.effect(
		"keeps a selected entry rendered even when earlier files push it past the initial slice",
		() =>
			Effect.gen(function* () {
				const total = WORKING_COPY_SECTION_PAGE_SIZE + 5;
				const entries = Array.from({ length: total }, (_, idx) =>
					makeEntry(
						`file-${String(idx).padStart(4, "0")}.ts`,
						"unstaged",
						"untracked",
					),
				);
				const lastEntry = entries[total - 1]!;

				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: "1111111111111111111111111111111111111111",
					status: {
						entries,
						changedFileCount: total,
						operation: "none",
					},
					selectedEntryKey: workingCopyEntryKey(lastEntry),
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(Locator.attr("data-file-path", lastEntry.path))
					.toHaveAttribute("aria-pressed", "true");
			}),
	);

	it.effect(
		"shows empty messages for empty sections and emits RequestedClose",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: "1111111111111111111111111111111111111111",
					status: {
						entries: [makeEntry("only-staged.ts", "staged", "added")],
						changedFileCount: 1,
						operation: "none",
					},
					selectedEntryKey: null,
				});

				const unstagedSection = Locator.attr("data-section", "unstaged");
				const stagedSection = Locator.attr("data-section", "staged");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(Locator.text("1 changed file"))
					.toExist()
					.expect(
						Locator.inside(
							unstagedSection,
							Locator.text("No unstaged changes."),
						),
					)
					.toExist()
					.props({
						repositoryId: "repo-1",
						headCommitHash: "1111111111111111111111111111111111111111",
						status: {
							entries: [makeEntry("only-unstaged.ts", "unstaged", "untracked")],
							changedFileCount: 1,
							operation: "none",
						},
						selectedEntryKey: null,
					})
					.expect(
						Locator.inside(stagedSection, Locator.text("No staged changes.")),
					)
					.toExist();

				expect(JSON.stringify(scene.view)).toContain(
					'"key":"repo-1:commit-form"',
				);

				scene
					.childEmit(
						CommitForm,
						"repo-1:commit-form",
						CommitFormEvents.Committed({
							hash: "2222222222222222222222222222222222222222",
							amended: false,
						}),
					)
					.emitted(
						WorkingCopyPanelEvents.Committed({
							hash: "2222222222222222222222222222222222222222",
							amended: false,
						}),
					)
					.click(HtmlLocator.role("button", { name: "Close working copy" }))
					.emitted(WorkingCopyPanelEvents.RequestedClose());
			}),
	);

	it.effect(
		"confirms single-file discard (tracked & untracked) and cancels without mutating (AC-101)",
		() =>
			Effect.gen(function* () {
				const tracked = makeEntry("src/app.ts", "unstaged", "modified");
				const untracked = makeEntry("notes/new.md", "unstaged", "untracked");
				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: "1111111111111111111111111111111111111111",
					status: {
						entries: [tracked, untracked],
						changedFileCount: 2,
						operation: "none",
					},
					selectedEntryKey: null,
				});

				// 1. Tracked file: open dialog, verify copy, cancel -> no command dispatched.
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.click(HtmlLocator.role("button", { name: "Discard src/app.ts" }))
					.emitted(WorkingCopyPanelEvents.DialogOpenChanged({ open: true }))
					.expect(
						HtmlLocator.role("dialog", {
							name: "Discard unstaged changes to 1 file?",
						}),
					)
					.toExist()
					.expect(Locator.text("src/app.ts"))
					.toExist()
					.expect(Locator.text("0 untracked files will be deleted."))
					.toExist()
					.expect(Locator.text("This cannot be undone."))
					.toExist()
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(WorkingCopyPanelEvents.DialogOpenChanged({ open: false }))
					.expect(Locator.attr("data-dialog", "discard-unstaged"))
					.toBeAbsent();

				// 2. Untracked file: open dialog, verify untracked deletion warning, confirm.
				scene
					.click(HtmlLocator.role("button", { name: "Discard notes/new.md" }))
					.emitted(WorkingCopyPanelEvents.DialogOpenChanged({ open: true }))
					.expect(
						Locator.text(
							"1 untracked file will be permanently deleted, along with any empty directories it leaves behind.",
						),
					)
					.toExist()
					.click(
						Locator.inside(
							Locator.attr("data-dialog", "discard-unstaged"),
							HtmlLocator.role("button", { name: "Discard" }),
						),
					)
					.emitted(WorkingCopyPanelEvents.DialogOpenChanged({ open: false }))
					.expectExact(
						DiscardUnstagedChanges.make({
							repositoryId: "repo-1",
							targets: [
								{
									path: "notes/new.md",
									pathBytes: untracked.pathBytes,
									kind: "untracked",
								},
							],
						}),
					)
					.resolve(
						DiscardUnstagedChanges,
						WorkingCopyPanelMessage.SucceededDiscard({
							result: {
								restoredTrackedCount: 0,
								deletedUntrackedCount: 1,
								skippedConflictedCount: 0,
							},
						}),
					)
					.expectNone();
			}),
	);

	it.effect(
		"supports multi-select discard and Discard all including entries past the page limit while excluding conflicts (AC-101, AC-103)",
		() =>
			Effect.gen(function* () {
				const total = WORKING_COPY_SECTION_PAGE_SIZE + 5;
				const entries = [
					makeEntry("conflict.txt", "unstaged", "conflicted"),
					makeEntry("nested-repo/", "unstaged", "untracked"),
					makeEntry("moved.ts", "unstaged", "renamed", {
						oldPath: "old-moved.ts",
						oldPathBytes: Array.from(new TextEncoder().encode("old-moved.ts")),
					}),
					makeEntry("staged-only.ts", "staged", "added"),
					...Array.from({ length: total }, (_, idx) =>
						makeEntry(
							`file-${String(idx).padStart(4, "0")}.ts`,
							"unstaged",
							idx % 2 === 0 ? "modified" : "untracked",
						),
					),
				];

				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: "1111111111111111111111111111111111111111",
					status: {
						entries,
						changedFileCount: entries.length,
						operation: "none",
					},
					selectedEntryKey: null,
				});

				// Conflicted, embedded repo, unstaged rename, and staged entries have no Discard controls.
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("button", { name: "Discard conflict.txt" }))
					.toBeAbsent()
					.expect(
						HtmlLocator.role("checkbox", {
							name: "Select conflict.txt for discard",
						}),
					)
					.toBeAbsent()
					.expect(HtmlLocator.role("button", { name: "Discard nested-repo/" }))
					.toBeAbsent()
					.expect(HtmlLocator.role("button", { name: "Discard moved.ts" }))
					.toBeAbsent()
					.expect(
						HtmlLocator.role("button", { name: "Discard staged-only.ts" }),
					)
					.toBeAbsent();

				// Select two files and trigger Discard selected (2).
				const box0 = HtmlLocator.role("checkbox", {
					name: "Select file-0000.ts for discard",
				});
				const box1 = HtmlLocator.role("checkbox", {
					name: "Select file-0001.ts for discard",
				});
				scene
					.click(box0)
					.expect(box0)
					.toBeChecked(true)
					.click(box1)
					.expect(box1)
					.toBeChecked(true)
					.click(HtmlLocator.role("button", { name: "Discard selected (2)" }))
					.emitted(WorkingCopyPanelEvents.DialogOpenChanged({ open: true }))
					.expect(
						HtmlLocator.role("dialog", { name: "Discard 2 unstaged files?" }),
					)
					.toExist()
					.expect(Locator.text("1 untracked file will be permanently deleted"))
					.toExist()
					.click(HtmlLocator.role("button", { name: "Discard 2 files" }))
					.emitted(WorkingCopyPanelEvents.DialogOpenChanged({ open: false }))
					.expectExact(
						DiscardUnstagedChanges.make({
							repositoryId: "repo-1",
							targets: [
								{
									path: "file-0000.ts",
									pathBytes: entries[4]!.pathBytes,
									kind: "tracked",
								},
								{
									path: "file-0001.ts",
									pathBytes: entries[5]!.pathBytes,
									kind: "untracked",
								},
							],
						}),
					)
					.resolve(
						DiscardUnstagedChanges,
						WorkingCopyPanelMessage.SucceededDiscard({
							result: {
								restoredTrackedCount: 1,
								deletedUntrackedCount: 1,
								skippedConflictedCount: 0,
							},
						}),
					)
					.expectNone()
					.expect(box0)
					.toBeChecked(false);

				// Discard all must cover every non-conflicted unstaged entry (beyond page limit) and exclude conflicted.
				const expectedAllTargets = entries.slice(4).map((entry) => ({
					path: entry.path,
					pathBytes: entry.pathBytes,
					kind:
						entry.changeType === "untracked"
							? ("untracked" as const)
							: ("tracked" as const),
				}));
				scene
					.click(HtmlLocator.role("button", { name: "Discard all" }))
					.emitted(WorkingCopyPanelEvents.DialogOpenChanged({ open: true }))
					.expect(
						HtmlLocator.role("dialog", {
							name: `Discard all ${total} unstaged files?`,
						}),
					)
					.toExist()
					.expect(Locator.text("Conflicted files are left untouched."))
					.toExist()
					.click(
						Locator.inside(
							Locator.attr("data-dialog", "discard-unstaged"),
							HtmlLocator.role("button", { name: "Discard all" }),
						),
					)
					.emitted(WorkingCopyPanelEvents.DialogOpenChanged({ open: false }))
					.expectExact(
						DiscardUnstagedChanges.make({
							repositoryId: "repo-1",
							targets: expectedAllTargets,
						}),
					)
					.resolve(
						DiscardUnstagedChanges,
						WorkingCopyPanelMessage.SucceededDiscard({
							result: {
								restoredTrackedCount: Math.ceil(total / 2),
								deletedUntrackedCount: Math.floor(total / 2),
								skippedConflictedCount: 1,
							},
						}),
					)
					.expectNone();
			}),
	);

	it.effect(
		"hides Discard all when only conflicted unstaged files exist (AC-103)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: "1111111111111111111111111111111111111111",
					status: {
						entries: [makeEntry("conflict.txt", "unstaged", "conflicted")],
						changedFileCount: 1,
						operation: "merge",
					},
					selectedEntryKey: null,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("button", { name: "Discard all" }))
					.toBeAbsent()
					.expect(HtmlLocator.role("button", { name: "Discard conflict.txt" }))
					.toBeAbsent();
			}),
	);

	it.effect(
		"disables discard actions while an operation runs and surfaces command errors without retrying (AC-071, AC-093)",
		() =>
			Effect.gen(function* () {
				const entry = makeEntry("src/app.ts", "unstaged", "modified");
				const entryKey = workingCopyEntryKey(entry);
				const status: WorkingCopyStatus = {
					entries: [entry],
					changedFileCount: 1,
					operation: "none",
				};

				const story = yield* Story.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: "1111111111111111111111111111111111111111",
					status,
					selectedEntryKey: null,
				});

				story
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "fetch" },
					})
					.send(WorkingCopyPanelMessage.RequestedDiscardSingle({ entryKey }))
					.expectNone()
					.send(WorkingCopyPanelMessage.RequestedDiscardAll())
					.expectNone()
					.shared(OperationStateKey, { runningByRepository: {} })
					.send(WorkingCopyPanelMessage.RequestedDiscardSingle({ entryKey }))
					.emitted(WorkingCopyPanelEvents.DialogOpenChanged({ open: true }))
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.send(WorkingCopyPanelMessage.ConfirmedDiscard())
					.expectNone();

				const errScene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: "1111111111111111111111111111111111111111",
					status,
					selectedEntryKey: null,
				});
				const lockError: CommandError = {
					message:
						"Another git process is running (lock file: /repo/.git/index.lock).",
					output:
						"fatal: Unable to create '/repo/.git/index.lock': File exists.",
					command: "git --literal-pathspecs restore --worktree -- src/app.ts",
					exitCode: 128,
					failureClass: {
						kind: "IndexLocked",
						lockPath: "/repo/.git/index.lock",
					},
				};

				errScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(HtmlLocator.role("button", { name: "Discard src/app.ts" }))
					.toBeDisabled(false)
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "fetch" },
					})
					.expect(HtmlLocator.role("button", { name: "Discard src/app.ts" }))
					.toBeDisabled()
					.expect(HtmlLocator.role("button", { name: "Discard all" }))
					.toBeDisabled()
					.shared(OperationStateKey, { runningByRepository: {} })
					.click(HtmlLocator.role("button", { name: "Discard src/app.ts" }))
					.emitted(WorkingCopyPanelEvents.DialogOpenChanged({ open: true }))
					.click(
						Locator.inside(
							Locator.attr("data-dialog", "discard-unstaged"),
							HtmlLocator.role("button", { name: "Discard" }),
						),
					)
					.emitted(WorkingCopyPanelEvents.DialogOpenChanged({ open: false }))
					.expectExact(
						DiscardUnstagedChanges.make({
							repositoryId: "repo-1",
							targets: [
								{
									path: "src/app.ts",
									pathBytes: entry.pathBytes,
									kind: "tracked",
								},
							],
						}),
					)
					.resolve(
						DiscardUnstagedChanges,
						WorkingCopyPanelMessage.FailedDiscard({ error: lockError }),
					)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Discard unstaged changes failed/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/\/repo\/\.git\/index\.lock/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/git --literal-pathspecs restore --worktree/u)
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();
			}),
	);
});
