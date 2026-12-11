import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import type {
	CommandError,
	ConflictFile,
	WorkingCopyEntry,
} from "../ipc/bindings";
import { workingCopyEntryKey } from "../working-copy";
import { conflictBlockTextareaRef } from "./conflict-block-segment";
import {
	chooseBlockResolution,
	createInitialTextDraft,
	editBlockResultText,
} from "./conflict-resolution-state";
import {
	ConflictViewNoDeps,
	LoadConflictFile,
	ResolveConflictFile,
} from "./conflict-view";
import { ConflictViewEvents, ConflictViewMessage } from "./conflict-view-model";

function makeConflictedEntry(path: string): WorkingCopyEntry {
	return {
		path,
		oldPath: null,
		pathBytes: Array.from(new TextEncoder().encode(path)),
		oldPathBytes: null,
		changeType: "conflicted",
		side: "unstaged",
		conflicted: true,
	};
}

function makeTextConflictFile(
	path: string,
	overrides: Partial<ConflictFile> = {},
): ConflictFile {
	return {
		path,
		pathBytes: Array.from(new TextEncoder().encode(path)),
		version: `v1|${path}`,
		operation: "rebase",
		labels: {
			currentLabel: "Current (main)",
			incomingLabel: "Incoming (abc1234 — Add feature)",
		},
		content: {
			kind: "text",
			segments: [
				{
					kind: "unchanged",
					blockIndex: null,
					currentStartLine: 1,
					currentLines: ["const head = 1;"],
					currentLineEndings: ["\n"],
					incomingStartLine: 1,
					incomingLines: ["const head = 1;"],
					incomingLineEndings: ["\n"],
					resultLines: ["const head = 1;"],
					resultLineEndings: ["\n"],
				},
				{
					kind: "conflict",
					blockIndex: 0,
					currentStartLine: 2,
					currentLines: ["const first = 'main';"],
					currentLineEndings: ["\n"],
					incomingStartLine: 2,
					incomingLines: ["const first = 'topic';"],
					incomingLineEndings: ["\n"],
					resultLines: [],
					resultLineEndings: [],
				},
				{
					kind: "conflict",
					blockIndex: 1,
					currentStartLine: 3,
					currentLines: ["const second = 'main';"],
					currentLineEndings: ["\n"],
					incomingStartLine: 3,
					incomingLines: ["const second = 'topic';"],
					incomingLineEndings: ["\n"],
					resultLines: [],
					resultLineEndings: [],
				},
			],
			conflictCount: 2,
			lineEnding: "lf",
		},
		...overrides,
	};
}

describe("ConflictView HtmlScene", () => {
	it.effect(
		"lists conflicted files, renders D18 three-pane labels without ours/theirs, refuses unresolved Mark resolved, and saves resolved text (AC-064..AC-068)",
		() =>
			Effect.gen(function* () {
				const entryA = makeConflictedEntry("src/a.ts");
				const entryB = makeConflictedEntry("src/b.ts");
				const conflictA = makeTextConflictFile("src/a.ts");

				const scene = yield* HtmlScene.make(ConflictViewNoDeps, {
					repositoryId: "repo-1",
					conflictedEntries: [entryA, entryB],
					selectedEntryKey: workingCopyEntryKey(entryA),
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectExact(
						LoadConflictFile.make({
							repositoryId: "repo-1",
							pathBytes: entryA.pathBytes,
							generation: 1,
						}),
					)
					.resolve(
						LoadConflictFile,
						ConflictViewMessage.SucceededLoad({
							file: conflictA,
							generation: 1,
						}),
					)
					.expect(Locator.text("Current (main)"))
					.toExist()
					.expect(Locator.text("Incoming (abc1234 — Add feature)"))
					.toExist()
					.expect(Locator.text("0 of 2 resolved"))
					.toExist()
					.expect(Locator.text("const head = 1;"))
					.toExist();

				expect(JSON.stringify(scene.view).toLowerCase()).not.toContain("ours");
				expect(JSON.stringify(scene.view).toLowerCase()).not.toContain(
					"theirs",
				);

				// Clicking Mark resolved while block 0 is unresolved refuses, alerts, and focuses block 0.
				scene
					.click(HtmlLocator.role("button", { name: "Mark resolved" }))
					.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, { found: true })
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Conflict 1 of 2 is still unresolved/u)
					.expect(Locator.attr("data-conflict-block", "0"))
					.toHaveAttribute("data-highlighted-unresolved", "true");

				// Choose current for block 0 and edit block 1 directly; Result stays editable.
				const block0 = Locator.attr("data-conflict-block", "0");
				const block1 = Locator.attr("data-conflict-block", "1");
				const segmentsA =
					conflictA.content.kind === "text" ? conflictA.content.segments : [];
				const draftAfterChoice = chooseBlockResolution(
					createInitialTextDraft(2),
					segmentsA,
					0,
					"current",
				);
				const draftAfterEdit = editBlockResultText(
					draftAfterChoice,
					1,
					"const second = 'custom';",
				);
				scene
					.click(
						Locator.inside(
							block0,
							HtmlLocator.role("button", { name: "Use current" }),
						),
					)
					.emitted(
						ConflictViewEvents.DraftChanged({
							entryKey: workingCopyEntryKey(entryA),
							version: conflictA.version,
							draft: draftAfterChoice,
						}),
					)
					.expect(Locator.text("1 of 2 resolved"))
					.toExist()
					.type(
						Locator.inside(block1, Locator.tag("textarea")),
						"const second = 'custom';",
					)
					.emitted(
						ConflictViewEvents.DraftChanged({
							entryKey: workingCopyEntryKey(entryA),
							version: conflictA.version,
							draft: draftAfterEdit,
						}),
					)
					.expect(Locator.text("2 of 2 resolved"))
					.toExist()
					.click(HtmlLocator.role("button", { name: "Mark resolved" }))
					.expectExact(
						ResolveConflictFile.make({
							repositoryId: "repo-1",
							pathBytes: entryA.pathBytes,
							expectedVersion: conflictA.version,
							resolution: {
								kind: "text",
								content:
									"const head = 1;\nconst first = 'main';\nconst second = 'custom';\n",
							},
						}),
					)
					.resolve(
						ResolveConflictFile,
						ConflictViewMessage.SucceededResolve({
							result: { path: "src/a.ts", remainingConflictCount: 1 },
						}),
					)
					.emitted(
						ConflictViewEvents.ResolvedFile({
							path: "src/a.ts",
							remainingConflictCount: 1,
						}),
					);

				// Selecting another conflicted file emits SelectedFile; Back emits RequestedClose.
				scene
					.click(Locator.attr("data-conflict-path", "src/b.ts"))
					.emitted(
						ConflictViewEvents.SelectedFile({
							entryKey: workingCopyEntryKey(entryB),
						}),
					)
					.click(HtmlLocator.role("button", { name: "Back to graph" }))
					.emitted(ConflictViewEvents.RequestedClose());
			}),
	);

	it.effect(
		"offers whole-file choices for binary and deleted-on-one-side conflicts (AC-069)",
		() =>
			Effect.gen(function* () {
				const binEntry = makeConflictedEntry("assets/logo.png");
				const binScene = yield* HtmlScene.make(ConflictViewNoDeps, {
					repositoryId: "repo-1",
					conflictedEntries: [binEntry],
					selectedEntryKey: workingCopyEntryKey(binEntry),
				});

				binScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectExact(
						LoadConflictFile.make({
							repositoryId: "repo-1",
							pathBytes: binEntry.pathBytes,
							generation: 1,
						}),
					)
					.resolve(
						LoadConflictFile,
						ConflictViewMessage.SucceededLoad({
							file: {
								path: "assets/logo.png",
								pathBytes: binEntry.pathBytes,
								version: "v1|bin",
								operation: "none",
								labels: {
									currentLabel: "Current (main)",
									incomingLabel: "Incoming",
								},
								content: {
									kind: "wholeFile",
									reason: "binary",
									currentSize: 2048,
									incomingSize: 4096,
									currentDetail: null,
									incomingDetail: null,
								},
							},
							generation: 1,
						}),
					)
					.expect(HtmlLocator.role("button", { name: "Mark resolved" }))
					.toBeAbsent()
					.expect(Locator.text("Current (main)"))
					.toExist()
					.expect(Locator.text("Incoming"))
					.toExist()
					.click(HtmlLocator.role("button", { name: "Keep incoming" }))
					.expectExact(
						ResolveConflictFile.make({
							repositoryId: "repo-1",
							pathBytes: binEntry.pathBytes,
							expectedVersion: "v1|bin",
							resolution: { kind: "keepIncoming" },
						}),
					)
					.resolve(
						ResolveConflictFile,
						ConflictViewMessage.SucceededResolve({
							result: { path: "assets/logo.png", remainingConflictCount: 0 },
						}),
					)
					.emitted(
						ConflictViewEvents.ResolvedFile({
							path: "assets/logo.png",
							remainingConflictCount: 0,
						}),
					);

				const delEntry = makeConflictedEntry("old.txt");
				const delScene = yield* HtmlScene.make(ConflictViewNoDeps, {
					repositoryId: "repo-1",
					conflictedEntries: [delEntry],
					selectedEntryKey: workingCopyEntryKey(delEntry),
				});

				delScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectExact(
						LoadConflictFile.make({
							repositoryId: "repo-1",
							pathBytes: delEntry.pathBytes,
							generation: 1,
						}),
					)
					.resolve(
						LoadConflictFile,
						ConflictViewMessage.SucceededLoad({
							file: {
								path: "old.txt",
								pathBytes: delEntry.pathBytes,
								version: "v1|del",
								operation: "merge",
								labels: {
									currentLabel: "Current (main)",
									incomingLabel: "Incoming (topic)",
								},
								content: {
									kind: "deletedOnOneSide",
									currentPresent: true,
									incomingPresent: false,
									currentIsBinary: false,
									incomingIsBinary: false,
									currentSize: 120,
									incomingSize: null,
									currentDetail: null,
									incomingDetail: null,
								},
							},
							generation: 1,
						}),
					)
					.expect(HtmlLocator.role("button", { name: "Keep current" }))
					.toExist()
					.expect(HtmlLocator.role("button", { name: "Keep incoming" }))
					.toBeAbsent()
					.click(HtmlLocator.role("button", { name: "Delete file" }))
					.expectNone()
					.expect(HtmlLocator.role("alertdialog"))
					.toHaveText(/old\.txt/u)
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.expect(HtmlLocator.role("alertdialog"))
					.toBeAbsent()
					.click(HtmlLocator.role("button", { name: "Delete file" }))
					.click(HtmlLocator.role("button", { name: "Confirm delete" }))
					.expectExact(
						ResolveConflictFile.make({
							repositoryId: "repo-1",
							pathBytes: delEntry.pathBytes,
							expectedVersion: "v1|del",
							resolution: { kind: "deleteFile" },
						}),
					)
					.resolve(
						ResolveConflictFile,
						ConflictViewMessage.SucceededResolve({
							result: { path: "old.txt", remainingConflictCount: 0 },
						}),
					)
					.emitted(
						ConflictViewEvents.ResolvedFile({
							path: "old.txt",
							remainingConflictCount: 0,
						}),
					);
			}),
	);

	it.effect(
		"disables resolution controls while tab operation is busy and surfaces command errors without retrying (AC-071, AC-093)",
		() =>
			Effect.gen(function* () {
				const entry = makeConflictedEntry("src/a.ts");
				const conflictFile = makeTextConflictFile("src/a.ts");
				const lockError: CommandError = {
					message: "Another git process is running.",
					output:
						"fatal: Unable to create '/repo/.git/index.lock': File exists.",
					command: "git add -- src/a.ts",
					exitCode: 128,
					failureClass: {
						kind: "IndexLocked",
						lockPath: "/repo/.git/index.lock",
					},
				};

				const scene = yield* HtmlScene.make(ConflictViewNoDeps, {
					repositoryId: "repo-1",
					conflictedEntries: [entry],
					selectedEntryKey: workingCopyEntryKey(entry),
				});

				const segments =
					conflictFile.content.kind === "text"
						? conflictFile.content.segments
						: [];
				const draftStep1 = chooseBlockResolution(
					createInitialTextDraft(2),
					segments,
					0,
					"current",
				);
				const draftStep2 = chooseBlockResolution(
					draftStep1,
					segments,
					1,
					"incoming",
				);

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectExact(
						LoadConflictFile.make({
							repositoryId: "repo-1",
							pathBytes: entry.pathBytes,
							generation: 1,
						}),
					)
					.resolve(
						LoadConflictFile,
						ConflictViewMessage.SucceededLoad({
							file: conflictFile,
							generation: 1,
						}),
					)
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "fetch" },
					})
					.expect(HtmlLocator.role("button", { name: "Mark resolved" }))
					.toBeDisabled()
					.expect(
						Locator.inside(
							Locator.attr("data-conflict-block", "0"),
							HtmlLocator.role("button", { name: "Use current" }),
						),
					)
					.toBeDisabled()
					.shared(OperationStateKey, { runningByRepository: {} })
					.click(
						Locator.inside(
							Locator.attr("data-conflict-block", "0"),
							HtmlLocator.role("button", { name: "Use current" }),
						),
					)
					.emitted(
						ConflictViewEvents.DraftChanged({
							entryKey: workingCopyEntryKey(entry),
							version: conflictFile.version,
							draft: draftStep1,
						}),
					)
					.click(
						Locator.inside(
							Locator.attr("data-conflict-block", "1"),
							HtmlLocator.role("button", { name: "Use incoming" }),
						),
					)
					.emitted(
						ConflictViewEvents.DraftChanged({
							entryKey: workingCopyEntryKey(entry),
							version: conflictFile.version,
							draft: draftStep2,
						}),
					)
					.click(HtmlLocator.role("button", { name: "Mark resolved" }))
					.expectExact(
						ResolveConflictFile.make({
							repositoryId: "repo-1",
							pathBytes: entry.pathBytes,
							expectedVersion: conflictFile.version,
							resolution: {
								kind: "text",
								content:
									"const head = 1;\nconst first = 'main';\nconst second = 'topic';\n",
							},
						}),
					)
					.resolve(
						ResolveConflictFile,
						ConflictViewMessage.FailedResolve({ error: lockError }),
					)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/Resolve conflict failed/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/\/repo\/\.git\/index\.lock/u)
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();

				// Verify ref helper produces expected ref name for focus command.
				expect(conflictBlockTextareaRef(0).name).toBe("ConflictBlock:0");
			}),
	);

	it.effect(
		"restores cached draft matching conflict version, collapses huge unchanged context until expanded, and shows submodule details",
		() =>
			Effect.gen(function* () {
				const entry = makeConflictedEntry("huge.ts");
				const unchangedLines = Array.from(
					{ length: 25 },
					(_, i) => `const u${i} = ${i};`,
				);
				const unchangedEndings = Array.from({ length: 25 }, () => "\n");
				const hugeFile: ConflictFile = {
					path: "huge.ts",
					pathBytes: entry.pathBytes,
					version: "v1|huge",
					operation: "merge",
					labels: {
						currentLabel: "Current (main)",
						incomingLabel: "Incoming (topic)",
					},
					content: {
						kind: "text",
						segments: [
							{
								kind: "unchanged",
								blockIndex: null,
								currentStartLine: 1,
								currentLines: unchangedLines,
								currentLineEndings: unchangedEndings,
								incomingStartLine: 1,
								incomingLines: unchangedLines,
								incomingLineEndings: unchangedEndings,
								resultLines: unchangedLines,
								resultLineEndings: unchangedEndings,
							},
							{
								kind: "conflict",
								blockIndex: 0,
								currentStartLine: 26,
								currentLines: ["a"],
								currentLineEndings: ["\n"],
								incomingStartLine: 26,
								incomingLines: ["b"],
								incomingLineEndings: ["\n"],
								resultLines: [],
								resultLineEndings: [],
							},
						],
						conflictCount: 1,
						lineEnding: "lf",
					},
				};
				const initialDraft = createInitialTextDraft(1);
				const cachedDraft =
					hugeFile.content.kind === "text"
						? chooseBlockResolution(
								initialDraft,
								hugeFile.content.segments,
								0,
								"current",
							)
						: initialDraft;

				const scene = yield* HtmlScene.make(ConflictViewNoDeps, {
					repositoryId: "repo-1",
					conflictedEntries: [entry],
					selectedEntryKey: workingCopyEntryKey(entry),
					savedDraft: { version: "v1|huge", draft: cachedDraft },
				});
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectExact(
						LoadConflictFile.make({
							repositoryId: "repo-1",
							pathBytes: entry.pathBytes,
							generation: 1,
						}),
					)
					.resolve(
						LoadConflictFile,
						ConflictViewMessage.SucceededLoad({
							file: hugeFile,
							generation: 1,
						}),
					)
					.expect(Locator.text("1 of 1 resolved"))
					.toExist()
					.expect(Locator.text("Lines 1–25 unchanged"))
					.toExist()
					.expect(Locator.text("const u0 = 0;"))
					.toBeAbsent()
					.click(
						HtmlLocator.role("button", { name: "Show 25 unchanged lines" }),
					)
					.expect(Locator.text("const u0 = 0;"))
					.toExist();

				const subEntry = makeConflictedEntry("vendor/sub");
				const subScene = yield* HtmlScene.make(ConflictViewNoDeps, {
					repositoryId: "repo-1",
					conflictedEntries: [subEntry],
					selectedEntryKey: workingCopyEntryKey(subEntry),
				});
				subScene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expectExact(
						LoadConflictFile.make({
							repositoryId: "repo-1",
							pathBytes: subEntry.pathBytes,
							generation: 1,
						}),
					)
					.resolve(
						LoadConflictFile,
						ConflictViewMessage.SucceededLoad({
							file: {
								path: "vendor/sub",
								pathBytes: subEntry.pathBytes,
								version: "v1|sub",
								operation: "merge",
								labels: {
									currentLabel: "Current (main)",
									incomingLabel: "Incoming (topic)",
								},
								content: {
									kind: "wholeFile",
									reason: "gitlink",
									currentSize: null,
									incomingSize: null,
									currentDetail: "Submodule commit 1111111",
									incomingDetail: "Submodule commit 2222222",
								},
							},
							generation: 1,
						}),
					)
					.expect(Locator.text("Submodule conflict"))
					.toExist()
					.expect(Locator.text("Submodule commit 1111111"))
					.toExist()
					.expect(Locator.text("Submodule commit 2222222"))
					.toExist();
			}),
	);
});
