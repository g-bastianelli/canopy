import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { ObserveDiffViewport, RevealReviewFile } from "../commit-detail";
import { OperationStateKey } from "../components";
import type {
	CommandError,
	WorkingCopyEntry,
	WorkingCopyFileDiff,
	WorkingCopyStatus,
} from "../ipc/bindings";
import { CommitForm } from "./commit-form";
import { CommitFormEvents } from "./commit-form-model";
import { workingCopyAnchor, workingCopyEntryKey } from "./working-copy-node";
import {
	DiscardUnstagedChanges,
	LoadWorkingCopyFileDiff,
	ObserveWorkingCopySync,
	StageWorkingCopyFile,
	StageWorkingCopyLines,
	UnstageWorkingCopyFile,
	UnstageWorkingCopyLines,
	WorkingCopyPanelNoDeps,
} from "./working-copy-panel";
import {
	createInitialWorkingCopyPanelModel,
	WORKING_COPY_SECTION_PAGE_SIZE,
	WorkingCopyPanelEvents,
	WorkingCopyPanelMessage,
} from "./working-copy-panel-model";

import {
	planWorkingCopySyncTransition,
	planMeasuredReview,
} from "./working-copy-panel-transitions";

function toBytes(value: string): Array<number> {
	return Array.from(new TextEncoder().encode(value));
}

function makeEntry(
	path: string,
	side: WorkingCopyEntry["side"],
	changeType: WorkingCopyEntry["changeType"],
	overrides: Partial<WorkingCopyEntry> = {},
): WorkingCopyEntry {
	return {
		path,
		oldPath: null,
		pathBytes: toBytes(path),
		oldPathBytes: null,
		changeType,
		side,
		conflicted: changeType === "conflicted",
		...overrides,
	};
}

function makeTextDiff(
	path: string,
	side: WorkingCopyEntry["side"],
	overrides: Partial<WorkingCopyFileDiff> = {},
): WorkingCopyFileDiff {
	return {
		side,
		diff: {
			path,
			oldPath: null,
			status: "modified",
			isBinary: false,
			additions: 2,
			deletions: 1,
			oldMode: "100644",
			newMode: "100644",
			isTruncated: false,
			hunks: [
				{
					header: "@@ -1,3 +1,4 @@",
					oldStart: 1,
					oldCount: 3,
					newStart: 1,
					newCount: 4,
					lines: [
						{ kind: "context", oldLine: 1, newLine: 1, text: "const a = 1;" },
						{
							kind: "deletion",
							oldLine: 2,
							newLine: null,
							text: "const oldLine = 2;",
						},
						{
							kind: "addition",
							oldLine: null,
							newLine: 2,
							text: "const newOne = 2;",
						},
						{
							kind: "addition",
							oldLine: null,
							newLine: 3,
							text: "const newTwo = 3;",
						},
					],
				},
			],
		},
		isUntracked: false,
		isConflicted: false,
		canStageLines: true,
		diffFingerprint: `fp-${side}-${path}`,
		...overrides,
	};
}

describe("WorkingCopyPanel Scene", () => {
	it.effect("shows one pending retry until the working copy read settles", () =>
		Effect.gen(function* () {
			const entry = makeEntry("app.ts", "unstaged", "modified");
			const entryKey = workingCopyEntryKey(entry);
			const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
				repositoryId: "repo-1",
				headCommitHash: null,
				selectedEntryKey: entryKey,
				status: {
					entries: [entry],
					changedFileCount: 1,
					operation: "none",
					operationIdentity: null,
					canSkipOperation: false,
				},
			});
			const error: CommandError = {
				message: "missing blob",
				output: "",
				command: "git diff",
				exitCode: 128,
				failureClass: { kind: "Other" },
			};
			const retry = HtmlLocator.role("button", { name: "Retry" });
			scene
				.shared(OperationStateKey, { runningByRepository: {} })
				.expectMount(
					ObserveWorkingCopySync({
						reviewOpen: true,
						selectedEntryKey: entryKey,
						statusRevision: 0,
					}),
				)
				.resolve(
					LoadWorkingCopyFileDiff,
					WorkingCopyPanelMessage.FailedLoadFileDiff({
						entryKey,
						generation: 1,
						error,
					}),
				)
				.expectMount(RevealReviewFile())
				.expectMount(ObserveDiffViewport({ jump: 1, revision: 1 }))
				.click(retry)
				.expect(retry)
				.toBeAbsent()
				.expect(Locator.text("Loading…"))
				.toExist()
				.expectExact(LoadWorkingCopyFileDiff)
				.resolve(
					LoadWorkingCopyFileDiff,
					WorkingCopyPanelMessage.FailedLoadFileDiff({
						entryKey,
						generation: 2,
						error,
					}),
				)
				.expectMount(ObserveDiffViewport({ jump: 1, revision: 2 }))
				.expect(retry)
				.toExist();
		}),
	);

	it.effect(
		"reloads a rejected diff on reselection without a status update",
		() =>
			Effect.gen(function* () {
				const entry = makeEntry("app.ts", "unstaged", "modified");
				const entryKey = workingCopyEntryKey(entry);
				const diff = makeTextDiff(entry.path, entry.side);
				const story = yield* Story.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: null,
					selectedEntryKey: entryKey,
					status: {
						entries: [entry],
						changedFileCount: 1,
						operation: "none",
						operationIdentity: null,
						canSkipOperation: false,
					},
				});
				const click = WorkingCopyPanelMessage.ClickedEntry({ entryKey });
				const selected = WorkingCopyPanelEvents.SelectedEntry({ entryKey });
				story
					.shared(OperationStateKey, { runningByRepository: {} })
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey,
							generation: 1,
							diff,
						}),
					)
					.send(click)
					.emitted(selected)
					.expectNone()
					.send(
						WorkingCopyPanelMessage.ToggledDiffLine({
							entryKey,
							hunkIndex: 0,
							lineIndex: 1,
							shiftKey: false,
						}),
					)
					.send(WorkingCopyPanelMessage.ClickedStageLines())
					.resolve(
						StageWorkingCopyLines,
						WorkingCopyPanelMessage.FailedStageLines({
							entryKey,
							expectedFingerprint: diff.diffFingerprint,
							error: {
								message: "The file changed since its diff was loaded.",
								output: "",
								command: "",
								exitCode: null,
								failureClass: { kind: "Other" },
							},
						}),
					)
					.send(WorkingCopyPanelMessage.ClickedStageLines())
					.expectNone()
					.send(click)
					.emitted(selected)
					.keepPending(LoadWorkingCopyFileDiff)
					.send(WorkingCopyPanelMessage.RequestedRetryFileDiff({ entryKey }))
					.expectExact(LoadWorkingCopyFileDiff)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey,
							generation: 2,
							diff: { ...diff, diffFingerprint: "updated" },
						}),
					);
				expect(story.model.selectedLineKeys).toEqual([]);
				expect(story.model.files[entryKey]).toMatchObject({
					diff: { diffFingerprint: "updated" },
				});
			}),
	);

	it("counts only the replacement height after a partial unstage and a jump", () => {
		const deletion = makeEntry("a.ts", "staged", "deleted");
		const modified = makeEntry("a.ts", "staged", "modified");
		const previousKey = workingCopyEntryKey(deletion);
		const { model } = createInitialWorkingCopyPanelModel(
			previousKey,
			[deletion],
			0,
		);
		const window = {
			height: 320,
			activeKey: previousKey,
			files: [
				{
					key: previousKey,
					anchor: workingCopyAnchor(deletion),
					top: 1000,
					height: 8000,
				},
			],
		};
		const synced = planWorkingCopySyncTransition(
			{ ...model, review: { ...model.review, window } },
			"repo-1",
			[modified],
			null,
			1,
			true,
		);
		const next = planMeasuredReview(synced.model, "repo-1", [modified], {
			height: 320,
			activeKey: null,
			files: [],
		});
		expect(next.model.review.heights).toEqual({
			[workingCopyEntryKey(modified)]: 8000,
		});
	});

	it.effect(
		"opens conflicts in the resolver without offering ordinary staging",
		() =>
			Effect.gen(function* () {
				const conflict = makeEntry("conflict.ts", "unstaged", "conflicted");
				const entry = makeEntry("ok.ts", "unstaged", "modified");
				const key = workingCopyEntryKey(entry);
				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: null,
					selectedEntryKey: key,
					status: {
						entries: [entry, conflict],
						changedFileCount: 2,
						operation: "none",
						operationIdentity: null,
						canSkipOperation: false,
					},
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: true,
							selectedEntryKey: key,
							statusRevision: 0,
						}),
					)
					.expectMount(RevealReviewFile())
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 0 }))
					.expectExact(LoadWorkingCopyFileDiff)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: key,
							generation: 1,
							diff: makeTextDiff(entry.path, entry.side),
						}),
					)
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 1 }))
					.mounted(ObserveDiffViewport, {
						height: 320,
						activeKey: workingCopyEntryKey(conflict),
						files: [{ key: workingCopyEntryKey(conflict), top: 0 }],
					})
					.expectMount(RevealReviewFile())
					.expectNone()
					.expect(HtmlLocator.role("button", { name: "Stage conflict.ts" }))
					.toBeAbsent()
					.expect(
						Locator.inside(
							Locator.attr("data-review-path", conflict.path),
							Locator.attr("data-action", "stage-diff-file"),
						),
					)
					.toBeAbsent()
					.click(HtmlLocator.role("button", { name: "Resolve conflict.ts" }))
					.emitted(
						WorkingCopyPanelEvents.SelectedEntry({
							entryKey: workingCopyEntryKey(conflict),
						}),
					)
					.expectNone();
			}),
	);

	it.effect(
		"keeps whole-file staging available on a collapsed, stale diff",
		() =>
			Effect.gen(function* () {
				const entry = makeEntry("app.ts", "unstaged", "modified");
				const key = workingCopyEntryKey(entry);
				const props = {
					repositoryId: "repo-1",
					headCommitHash: null,
					selectedEntryKey: key,
					status: {
						entries: [entry],
						changedFileCount: 1,
						operation: "none",
						operationIdentity: null,
						canSkipOperation: false,
					} satisfies WorkingCopyStatus,
				};
				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, props);
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: true,
							selectedEntryKey: key,
							statusRevision: 0,
						}),
					)
					.expectExact(LoadWorkingCopyFileDiff)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: key,
							generation: 1,
							diff: makeTextDiff(entry.path, entry.side),
						}),
					)
					.expectMount(RevealReviewFile())
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 1 }))
					.click(
						HtmlLocator.role("button", {
							name: "Select removed line 2: const oldLine = 2;",
						}),
					)
					.click(HtmlLocator.role("button", { name: "Collapse app.ts" }))
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 2 }))
					.props({ ...props, statusRevision: 1 })
					.mounted(ObserveWorkingCopySync, {
						reviewOpen: true,
						selectedEntryKey: key,
						statusRevision: 1,
					})
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 3 }))
					.expect(Locator.attr("data-action", "stage-lines"))
					.toBeDisabled()
					.expect(Locator.attr("data-action", "stage-diff-file"))
					.toBeDisabled(false)
					.click(Locator.attr("data-action", "stage-diff-file"))
					.expectExact(StageWorkingCopyFile)
					.resolve(
						StageWorkingCopyFile,
						WorkingCopyPanelMessage.SucceededStageFile(),
					)
					.emitted(WorkingCopyPanelEvents.MutatedWorkingCopy());
			}),
	);

	it.effect(
		"stops loading diffs after closing a review opened without a selected file",
		() =>
			Effect.gen(function* () {
				const entry = makeEntry("app.ts", "unstaged", "modified");
				const key = workingCopyEntryKey(entry);
				const props = {
					repositoryId: "repo-1",
					headCommitHash: null,
					selectedEntryKey: null,
					status: {
						entries: [entry],
						changedFileCount: 1,
						operation: "none",
						operationIdentity: null,
						canSkipOperation: false,
					} satisfies WorkingCopyStatus,
				};
				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					...props,
					reviewOpen: true,
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: true,
							selectedEntryKey: null,
							statusRevision: 0,
						}),
					)
					.mounted(ObserveDiffViewport, {
						height: 360,
						activeKey: key,
						files: [{ key, top: 0 }],
					})
					.expectMount(RevealReviewFile())
					.expectExact(LoadWorkingCopyFileDiff)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: key,
							generation: 1,
							diff: makeTextDiff(entry.path, entry.side),
						}),
					)
					.expectMount(ObserveDiffViewport({ jump: 0, revision: 1 }))
					.props({ ...props, reviewOpen: false })
					.mounted(ObserveWorkingCopySync, {
						reviewOpen: false,
						selectedEntryKey: null,
						statusRevision: 0,
					})
					.props({ ...props, reviewOpen: false, statusRevision: 1 })
					.mounted(ObserveWorkingCopySync, {
						reviewOpen: false,
						selectedEntryKey: null,
						statusRevision: 1,
					})
					.expectNone();
			}),
	);

	it.effect(
		"loads the next visible diff and stages lines from the correct side of the same path",
		() =>
			Effect.gen(function* () {
				const path = "src/both.ts";
				const unstaged = makeEntry(path, "unstaged", "modified");
				const staged = makeEntry(path, "staged", "modified");
				const first = workingCopyEntryKey(unstaged);
				const second = workingCopyEntryKey(staged);
				const stagedDiff = makeTextDiff(path, "staged");
				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: null,
					selectedEntryKey: first,
					status: {
						entries: [unstaged, staged],
						changedFileCount: 1,
						operation: "none",
						operationIdentity: null,
						canSkipOperation: false,
					},
				});
				const firstLine = HtmlLocator.role("button", {
					name: "Select removed line 2: const oldLine = 2;",
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: true,
							selectedEntryKey: first,
							statusRevision: 0,
						}),
					)
					.expectExact(LoadWorkingCopyFileDiff)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: first,
							diff: makeTextDiff(path, "unstaged"),
							generation: 1,
						}),
					)
					.expectMount(RevealReviewFile())
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 1 }))
					.click(firstLine)
					.mounted(ObserveDiffViewport, {
						height: 320,
						activeKey: second,
						files: [
							{ key: first, top: 136 },
							{ key: second, top: 0 },
						],
					})
					.expectMount(RevealReviewFile())
					.expectExact(
						LoadWorkingCopyFileDiff.make({
							repositoryId: "repo-1",
							entryKey: second,
							side: "staged",
							pathBytes: staged.pathBytes,
							oldPathBytes: null,
							generation: 2,
						}),
					)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: second,
							diff: stagedDiff,
							generation: 2,
						}),
					)
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 2 }))
					.expect(Locator.attr("data-side", "staged"))
					.toHaveAttribute("aria-pressed", "true")
					.expect(Locator.className("diff-viewport"))
					.toHaveCount(1)
					.expect(Locator.className("diff-viewer"))
					.toHaveCount(2)
					.click(firstLine)
					.expect(Locator.className("diff-line-selected"))
					.toHaveCount(1)
					.click(Locator.attr("data-action", "unstage-lines"))
					.expectExact(
						UnstageWorkingCopyLines.make({
							repositoryId: "repo-1",
							pathBytes: staged.pathBytes,
							entryKey: second,
							oldPathBytes: null,
							selectedLines: [{ hunkIndex: 0, lineIndex: 1 }],
							expectedFingerprint: stagedDiff.diffFingerprint,
						}),
					)
					.resolve(
						UnstageWorkingCopyLines,
						WorkingCopyPanelMessage.SucceededUnstageLines(),
					)
					.emitted(WorkingCopyPanelEvents.MutatedWorkingCopy());
			}),
	);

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
					operationIdentity: null,
					canSkipOperation: false,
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
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: false,
							selectedEntryKey: null,
							statusRevision: 0,
						}),
					)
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
		"emits SelectedEntry on click, loads diff, and reflects controlled selectedEntryKey",
		() =>
			Effect.gen(function* () {
				const entryA = makeEntry("src/a.ts", "unstaged", "modified");
				const entryB = makeEntry("src/b.ts", "staged", "added");
				const initialStatus: WorkingCopyStatus = {
					entries: [entryA, entryB],
					changedFileCount: 2,
					operation: "none",
					operationIdentity: null,
					canSkipOperation: false,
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
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: false,
							selectedEntryKey: null,
							statusRevision: 0,
						}),
					)
					.click(fileA)
					.emitted(WorkingCopyPanelEvents.SelectedEntry({ entryKey: keyA }))
					.expectExact(
						LoadWorkingCopyFileDiff.make({
							repositoryId: "repo-1",
							entryKey: keyA,
							side: "unstaged",
							pathBytes: entryA.pathBytes,
							oldPathBytes: null,
							generation: 1,
						}),
					)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: keyA,
							diff: makeTextDiff("src/a.ts", "unstaged"),
							generation: 1,
						}),
					)
					.props({
						repositoryId: "repo-1",
						headCommitHash: "1111111111111111111111111111111111111111",
						status: initialStatus,
						selectedEntryKey: keyA,
					})
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: true,
							selectedEntryKey: keyA,
							statusRevision: 0,
						}),
					)
					.expectMount(RevealReviewFile())
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 1 }))
					.expect(Locator.attr("data-review-path", "src/b.ts"))
					.toExist()
					.expect(fileA)
					.toHaveAttribute("aria-pressed", "true")
					.props({
						repositoryId: "repo-1",
						headCommitHash: "1111111111111111111111111111111111111111",
						status: initialStatus,
						selectedEntryKey: null,
					})
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: false,
							selectedEntryKey: null,
							statusRevision: 0,
						}),
					)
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
						operationIdentity: null,
						canSkipOperation: false,
					},
					selectedEntryKey: null,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: false,
							selectedEntryKey: null,
							statusRevision: 0,
						}),
					)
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
		"paginates from the selected file past two pages and focuses the first new row",
		() =>
			Effect.gen(function* () {
				const total = 500;
				const entries = Array.from({ length: total }, (_, idx) =>
					makeEntry(
						`file-${String(idx).padStart(4, "0")}.ts`,
						"unstaged",
						"untracked",
					),
				);
				const lastEntry = entries[450];
				if (!lastEntry) throw new Error("Missing file at index 450");
				const lastKey = workingCopyEntryKey(lastEntry);

				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: "1111111111111111111111111111111111111111",
					status: {
						entries,
						changedFileCount: total,
						operation: "none",
						operationIdentity: null,
						canSkipOperation: false,
					},
					selectedEntryKey: lastKey,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: true,
							selectedEntryKey: lastKey,
							statusRevision: 0,
						}),
					)
					.expectExact(
						LoadWorkingCopyFileDiff.make({
							repositoryId: "repo-1",
							entryKey: lastKey,
							side: "unstaged",
							pathBytes: lastEntry.pathBytes,
							oldPathBytes: null,
							generation: 1,
						}),
					)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: lastKey,
							diff: {
								...makeTextDiff(lastEntry.path, "unstaged"),
								isUntracked: true,
								canStageLines: false,
								diffFingerprint: "",
							},
							generation: 1,
						}),
					)
					.expectMount(RevealReviewFile())
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 1 }))
					.expect(Locator.attr("data-file-path", lastEntry.path))
					.toHaveAttribute("aria-pressed", "true")
					.expect(Locator.className("working-copy-file-item"))
					.toHaveCount(WORKING_COPY_SECTION_PAGE_SIZE)
					.expect(Locator.attr("data-file-path", "file-0250.ts"))
					.toBeAbsent()
					.click(
						HtmlLocator.role("button", { name: "Show more (49 remaining)" }),
					)
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(Locator.attr("data-file-path", "file-0499.ts"))
					.toExist()
					.click(
						HtmlLocator.role("button", { name: "Show previous (251 hidden)" }),
					)
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(Locator.attr("data-file-path", "file-0250.ts"))
					.toExist();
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
						operationIdentity: null,
						canSkipOperation: false,
					},
					selectedEntryKey: null,
				});

				const unstagedSection = Locator.attr("data-section", "unstaged");
				const stagedSection = Locator.attr("data-section", "staged");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: false,
							selectedEntryKey: null,
							statusRevision: 0,
						}),
					)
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
							operationIdentity: null,
							canSkipOperation: false,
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
						operationIdentity: null,
						canSkipOperation: false,
					},
					selectedEntryKey: null,
				});

				// 1. Tracked file: open dialog, verify copy, cancel -> no command dispatched.
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: false,
							selectedEntryKey: null,
							statusRevision: 0,
						}),
					)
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
		"stages and unstages whole files, passing oldPathBytes only for renames (AC-019)",
		() =>
			Effect.gen(function* () {
				const unstaged = makeEntry("src/mod.ts", "unstaged", "modified");
				const unstagedRenamed = makeEntry(
					"src/dst-u.ts",
					"unstaged",
					"renamed",
					{
						oldPath: "src/src-u.ts",
						oldPathBytes: toBytes("src/src-u.ts"),
					},
				);
				const renamed = makeEntry("src/new.ts", "staged", "renamed", {
					oldPath: "src/old.ts",
					oldPathBytes: toBytes("src/old.ts"),
				});
				const copied = makeEntry("src/copy.ts", "staged", "copied", {
					oldPath: "src/template.ts",
					oldPathBytes: toBytes("src/template.ts"),
				});

				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: null,
					status: {
						entries: [unstaged, unstagedRenamed, renamed, copied],
						changedFileCount: 4,
						operation: "none",
						operationIdentity: null,
						canSkipOperation: false,
					},
					selectedEntryKey: null,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: false,
							selectedEntryKey: null,
							statusRevision: 0,
						}),
					)
					.click(HtmlLocator.role("button", { name: "Stage src/mod.ts" }))
					.expectExact(
						StageWorkingCopyFile.make({
							repositoryId: "repo-1",
							pathBytes: unstaged.pathBytes,
							oldPathBytes: null,
						}),
					)
					.resolve(
						StageWorkingCopyFile,
						WorkingCopyPanelMessage.SucceededStageFile(),
					)
					.emitted(WorkingCopyPanelEvents.MutatedWorkingCopy())
					.click(HtmlLocator.role("button", { name: "Stage src/dst-u.ts" }))
					.expectExact(
						StageWorkingCopyFile.make({
							repositoryId: "repo-1",
							pathBytes: unstagedRenamed.pathBytes,
							oldPathBytes: unstagedRenamed.oldPathBytes,
						}),
					)
					.resolve(
						StageWorkingCopyFile,
						WorkingCopyPanelMessage.SucceededStageFile(),
					)
					.emitted(WorkingCopyPanelEvents.MutatedWorkingCopy())
					.click(HtmlLocator.role("button", { name: "Unstage src/new.ts" }))
					.expectExact(
						UnstageWorkingCopyFile.make({
							repositoryId: "repo-1",
							pathBytes: renamed.pathBytes,
							oldPathBytes: renamed.oldPathBytes,
						}),
					)
					.resolve(
						UnstageWorkingCopyFile,
						WorkingCopyPanelMessage.SucceededUnstageFile(),
					)
					.emitted(WorkingCopyPanelEvents.MutatedWorkingCopy())
					.click(HtmlLocator.role("button", { name: "Unstage src/copy.ts" }))
					.expectExact(
						UnstageWorkingCopyFile.make({
							repositoryId: "repo-1",
							pathBytes: copied.pathBytes,
							oldPathBytes: null,
						}),
					)
					.resolve(
						UnstageWorkingCopyFile,
						WorkingCopyPanelMessage.SucceededUnstageFile(),
					)
					.emitted(WorkingCopyPanelEvents.MutatedWorkingCopy());
			}),
	);

	it.effect(
		"selects lines in unstaged and staged diffs and triggers Stage lines / Unstage lines (AC-020, AC-021)",
		() =>
			Effect.gen(function* () {
				const unstagedEntry = makeEntry("src/app.ts", "unstaged", "modified");
				const unstagedKey = workingCopyEntryKey(unstagedEntry);
				const stagedEntry = makeEntry("src/moved.ts", "staged", "renamed", {
					oldPath: "src/orig.ts",
					oldPathBytes: toBytes("src/orig.ts"),
				});
				const stagedKey = workingCopyEntryKey(stagedEntry);
				const status: WorkingCopyStatus = {
					entries: [unstagedEntry, stagedEntry],
					changedFileCount: 2,
					operation: "none",
					operationIdentity: null,
					canSkipOperation: false,
				};

				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: null,
					status,
					selectedEntryKey: unstagedKey,
					statusRevision: 0,
				});

				const unstagedDiff = makeTextDiff("src/app.ts", "unstaged");
				const stagedDiff = makeTextDiff("src/moved.ts", "staged", {
					diff: {
						...makeTextDiff("src/moved.ts", "staged").diff,
						oldPath: "src/orig.ts",
						status: "renamed",
					},
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: true,
							selectedEntryKey: unstagedKey,
							statusRevision: 0,
						}),
					)
					.expectExact(
						LoadWorkingCopyFileDiff.make({
							repositoryId: "repo-1",
							entryKey: unstagedKey,
							side: "unstaged",
							pathBytes: unstagedEntry.pathBytes,
							oldPathBytes: null,
							generation: 1,
						}),
					)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: unstagedKey,
							diff: unstagedDiff,
							generation: 1,
						}),
					)
					.expectMount(RevealReviewFile())
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 1 }))
					.expect(Locator.attr("data-action", "stage-lines"))
					.toBeAbsent()
					// Select deletion line (hunk 0, line 1) and shift+click second addition (hunk 0, line 3).
					.click(
						HtmlLocator.role("button", {
							name: "Select removed line 2: const oldLine = 2;",
						}),
					)
					.fire(
						HtmlLocator.role("button", {
							name: "Select added line 3: const newTwo = 3;",
						}),
						"click",
						{ shift: true },
					)
					.expect(Locator.text("3 lines selected"))
					.toExist()
					.click(Locator.attr("data-action", "stage-lines"))
					.expectExact(
						StageWorkingCopyLines.make({
							repositoryId: "repo-1",
							pathBytes: unstagedEntry.pathBytes,
							entryKey: unstagedKey,
							selectedLines: [
								{ hunkIndex: 0, lineIndex: 1 },
								{ hunkIndex: 0, lineIndex: 2 },
								{ hunkIndex: 0, lineIndex: 3 },
							],
							expectedFingerprint: unstagedDiff.diffFingerprint,
						}),
					)
					.resolve(
						StageWorkingCopyLines,
						WorkingCopyPanelMessage.SucceededStageLines(),
					)
					.emitted(WorkingCopyPanelEvents.MutatedWorkingCopy())
					// Switch to staged renamed file and unstage one line.
					.click(Locator.attr("data-file-path", "src/moved.ts"))
					.emitted(
						WorkingCopyPanelEvents.SelectedEntry({ entryKey: stagedKey }),
					)
					.expectExact(
						LoadWorkingCopyFileDiff.make({
							repositoryId: "repo-1",
							entryKey: stagedKey,
							side: "staged",
							pathBytes: stagedEntry.pathBytes,
							oldPathBytes: stagedEntry.oldPathBytes,
							generation: 2,
						}),
					)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: stagedKey,
							diff: stagedDiff,
							generation: 2,
						}),
					)
					.expectMount(RevealReviewFile())
					.expectMount(ObserveDiffViewport({ jump: 2, revision: 2 }))
					.props({
						repositoryId: "repo-1",
						headCommitHash: null,
						status,
						selectedEntryKey: stagedKey,
						statusRevision: 1,
					})
					.mounted(ObserveWorkingCopySync, {
						reviewOpen: true,
						selectedEntryKey: stagedKey,
						statusRevision: 1,
					})
					.expectExact(
						LoadWorkingCopyFileDiff.make({
							repositoryId: "repo-1",
							entryKey: stagedKey,
							side: "staged",
							pathBytes: stagedEntry.pathBytes,
							oldPathBytes: stagedEntry.oldPathBytes,
							generation: 3,
						}),
					)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: stagedKey,
							diff: stagedDiff,
							generation: 3,
						}),
					)
					.expectMount(ObserveDiffViewport({ jump: 2, revision: 4 }))
					.click(
						Locator.inside(
							Locator.attr("data-review-path", stagedEntry.path),
							HtmlLocator.role("button", {
								name: "Select added line 2: const newOne = 2;",
							}),
						),
					)
					.click(Locator.attr("data-action", "unstage-lines"))
					.expectExact(
						UnstageWorkingCopyLines.make({
							repositoryId: "repo-1",
							pathBytes: stagedEntry.pathBytes,
							entryKey: stagedKey,
							oldPathBytes: stagedEntry.oldPathBytes,
							selectedLines: [{ hunkIndex: 0, lineIndex: 2 }],
							expectedFingerprint: stagedDiff.diffFingerprint,
						}),
					)
					.resolve(
						UnstageWorkingCopyLines,
						WorkingCopyPanelMessage.SucceededUnstageLines(),
					)
					.emitted(WorkingCopyPanelEvents.MutatedWorkingCopy());
			}),
	);

	it.effect(
		"offers whole-file staging only for binary and untracked files (AC-022)",
		() =>
			Effect.gen(function* () {
				const untracked = makeEntry("notes.txt", "unstaged", "untracked");
				const binary = makeEntry("logo.png", "unstaged", "modified");
				const untrackedKey = workingCopyEntryKey(untracked);
				const binaryKey = workingCopyEntryKey(binary);
				const status: WorkingCopyStatus = {
					entries: [untracked, binary],
					changedFileCount: 2,
					operation: "none",
					operationIdentity: null,
					canSkipOperation: false,
				};

				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: null,
					status,
					selectedEntryKey: untrackedKey,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: true,
							selectedEntryKey: untrackedKey,
							statusRevision: 0,
						}),
					)
					.expectExact(
						LoadWorkingCopyFileDiff.make({
							repositoryId: "repo-1",
							entryKey: untrackedKey,
							side: "unstaged",
							pathBytes: untracked.pathBytes,
							oldPathBytes: null,
							generation: 1,
						}),
					)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: untrackedKey,
							diff: {
								...makeTextDiff("notes.txt", "unstaged"),
								isUntracked: true,
								canStageLines: false,
								diffFingerprint: "",
							},
							generation: 1,
						}),
					)
					.expectMount(RevealReviewFile())
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 1 }))
					.expect(
						Locator.text(
							"Untracked file \u2014 only whole-file staging is available.",
						),
					)
					.toExist()
					.expect(Locator.className("diff-line-selectable"))
					.toBeAbsent()
					.expect(Locator.attr("data-action", "stage-lines"))
					.toBeAbsent()
					.expect(Locator.attr("data-action", "stage-diff-file"))
					.toExist()
					.click(Locator.attr("data-file-path", "logo.png"))
					.expectMount(RevealReviewFile())
					.emitted(
						WorkingCopyPanelEvents.SelectedEntry({ entryKey: binaryKey }),
					)
					.expectExact(
						LoadWorkingCopyFileDiff.make({
							repositoryId: "repo-1",
							entryKey: binaryKey,
							side: "unstaged",
							pathBytes: binary.pathBytes,
							oldPathBytes: null,
							generation: 2,
						}),
					)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: binaryKey,
							diff: {
								side: "unstaged",
								diff: {
									path: "logo.png",
									oldPath: null,
									status: "modified",
									isBinary: true,
									additions: null,
									deletions: null,
									oldMode: "100644",
									newMode: "100644",
									isTruncated: false,
									hunks: [],
								},
								isUntracked: false,
								isConflicted: false,
								canStageLines: false,
								diffFingerprint: "",
							},
							generation: 2,
						}),
					)
					.props({
						repositoryId: "repo-1",
						headCommitHash: null,
						status,
						selectedEntryKey: binaryKey,
					})
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: true,
							selectedEntryKey: binaryKey,
							statusRevision: 0,
						}),
					)
					.expect(
						Locator.text(
							"Binary file \u2014 diff not shown. Only whole-file staging is available.",
						),
					)
					.toExist()
					.expect(Locator.attr("data-action", "stage-lines"))
					.toBeAbsent()
					.expect(
						Locator.inside(
							Locator.attr("data-review-path", "logo.png"),
							Locator.attr("data-action", "stage-diff-file"),
						),
					)
					.toBeDisabled(false);
			}),
	);

	it.effect(
		"supports multi-select discard and Discard all including entries past the page limit while excluding conflicts (AC-101, AC-103)",
		() =>
			Effect.gen(function* () {
				const total = 500;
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
						operationIdentity: null,
						canSkipOperation: false,
					},
					selectedEntryKey: null,
				});

				// Conflicted, embedded repo, unstaged rename, and staged entries have no Discard controls.
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: false,
							selectedEntryKey: null,
							statusRevision: 0,
						}),
					)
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
						operationIdentity: null,
						canSkipOperation: false,
					},
					selectedEntryKey: null,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: false,
							selectedEntryKey: null,
							statusRevision: 0,
						}),
					)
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
					operationIdentity: null,
					canSkipOperation: false,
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
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: false,
							selectedEntryKey: null,
							statusRevision: 0,
						}),
					)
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

	it.effect(
		"gates all staging controls while an operation runs in the same tab (AC-071) and surfaces IndexLocked/Other errors without retrying (AC-070, AC-093)",
		() =>
			Effect.gen(function* () {
				const entry = makeEntry("src/app.ts", "unstaged", "modified");
				const key = workingCopyEntryKey(entry);
				const status: WorkingCopyStatus = {
					entries: [entry],
					changedFileCount: 1,
					operation: "none",
					operationIdentity: null,
					canSkipOperation: false,
				};

				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: null,
					status,
					selectedEntryKey: key,
				});

				const lockError: CommandError = {
					message:
						"Another git process is running (lock file: /repo/.git/index.lock).",
					output:
						"fatal: Unable to create '/repo/.git/index.lock': File exists.",
					command: "git add -- :(literal)src/app.ts",
					exitCode: 128,
					failureClass: {
						kind: "IndexLocked",
						lockPath: "/repo/.git/index.lock",
					},
				};

				scene
					// Busy in another repo does not block repo-1.
					.shared(OperationStateKey, {
						runningByRepository: { "repo-2": "stage other.ts" },
					})
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: true,
							selectedEntryKey: key,
							statusRevision: 0,
						}),
					)
					.expectExact(
						LoadWorkingCopyFileDiff.make({
							repositoryId: "repo-1",
							entryKey: key,
							side: "unstaged",
							pathBytes: entry.pathBytes,
							oldPathBytes: null,
							generation: 1,
						}),
					)
					.resolve(
						LoadWorkingCopyFileDiff,
						WorkingCopyPanelMessage.SucceededLoadFileDiff({
							entryKey: key,
							diff: makeTextDiff("src/app.ts", "unstaged"),
							generation: 1,
						}),
					)
					.expectMount(RevealReviewFile())
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 1 }))
					.expect(HtmlLocator.role("button", { name: "Stage src/app.ts" }))
					.toBeDisabled(false)
					// Busy in repo-1 disables row Stage, diff Stage file, and line selection.
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(HtmlLocator.role("button", { name: "Stage src/app.ts" }))
					.toBeDisabled()
					.expect(Locator.attr("data-action", "stage-diff-file"))
					.toBeDisabled()
					.expect(
						HtmlLocator.role("button", {
							name: "Select added line 2: const newOne = 2;",
						}),
					)
					.toBeDisabled()
					// Clearing operation enables staging; IndexLocked error shows lock path with no Retry.
					.shared(OperationStateKey, { runningByRepository: {} })
					.click(HtmlLocator.role("button", { name: "Stage src/app.ts" }))
					.expectExact(
						StageWorkingCopyFile.make({
							repositoryId: "repo-1",
							pathBytes: entry.pathBytes,
							oldPathBytes: null,
						}),
					)
					.resolve(
						StageWorkingCopyFile,
						WorkingCopyPanelMessage.FailedStageFile({ error: lockError }),
					)
					.expectMount(RevealReviewFile())
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 1 }))
					.expect(HtmlLocator.role("alert"))
					.toExist()
					.expect(
						Locator.text(
							"Another git process is running. Canopy leaves the lock file untouched.",
						),
					)
					.toExist()
					.expect(Locator.text("/repo/.git/index.lock"))
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Retry" }))
					.toBeAbsent()
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expectMount(RevealReviewFile())
					.expectMount(ObserveDiffViewport({ jump: 1, revision: 1 }))
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"emits RequestedStash when idle and disables Stash when an operation is running (AC-027, AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(WorkingCopyPanelNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: "1111111111111111111111111111111111111111",
					status: {
						entries: [makeEntry("dirty.ts", "unstaged", "modified")],
						changedFileCount: 1,
						operation: "none",
						operationIdentity: null,
						canSkipOperation: false,
					},
					selectedEntryKey: null,
				});

				const stashBtn = HtmlLocator.role("button", { name: "Stash" });

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectMount(
						ObserveWorkingCopySync({
							reviewOpen: false,
							selectedEntryKey: null,
							statusRevision: 0,
						}),
					)
					.expect(stashBtn)
					.toBeDisabled(false)
					.click(stashBtn)
					.emitted(WorkingCopyPanelEvents.RequestedStash())
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "stash changes" },
					})
					.expect(stashBtn)
					.toBeDisabled();
			}),
	);
});
