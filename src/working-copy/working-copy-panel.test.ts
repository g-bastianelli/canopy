import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { WorkingCopyEntry, WorkingCopyStatus } from "../ipc/bindings";
import { workingCopyEntryKey } from "./working-copy-node";
import { WorkingCopyPanel } from "./working-copy-panel";
import {
	WORKING_COPY_SECTION_PAGE_SIZE,
	WorkingCopyPanelEvents,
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

				const scene = yield* HtmlScene.make(WorkingCopyPanel, {
					repositoryId: "repo-1",
					status,
					selectedEntryKey: null,
				});

				const unstagedSection = Locator.attr("data-section", "unstaged");
				const stagedSection = Locator.attr("data-section", "staged");

				scene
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

				const scene = yield* HtmlScene.make(WorkingCopyPanel, {
					repositoryId: "repo-1",
					status: initialStatus,
					selectedEntryKey: null,
				});

				const fileA = Locator.attr("data-file-path", "src/a.ts");

				scene
					.click(fileA)
					.emitted(WorkingCopyPanelEvents.SelectedEntry({ entryKey: keyA }))
					.props({
						repositoryId: "repo-1",
						status: initialStatus,
						selectedEntryKey: keyA,
					})
					.expect(fileA)
					.toHaveAttribute("aria-pressed", "true")
					.props({
						repositoryId: "repo-1",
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

				const scene = yield* HtmlScene.make(WorkingCopyPanel, {
					repositoryId: "repo-1",
					status: {
						entries,
						changedFileCount: total,
						operation: "none",
					},
					selectedEntryKey: null,
				});

				scene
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

				const scene = yield* HtmlScene.make(WorkingCopyPanel, {
					repositoryId: "repo-1",
					status: {
						entries,
						changedFileCount: total,
						operation: "none",
					},
					selectedEntryKey: workingCopyEntryKey(lastEntry),
				});

				scene
					.expect(Locator.attr("data-file-path", lastEntry.path))
					.toHaveAttribute("aria-pressed", "true");
			}),
	);

	it.effect(
		"shows empty messages for empty sections and emits RequestedClose",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(WorkingCopyPanel, {
					repositoryId: "repo-1",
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
					.toExist()
					.click(HtmlLocator.role("button", { name: "Close working copy" }))
					.emitted(WorkingCopyPanelEvents.RequestedClose());
			}),
	);
});
