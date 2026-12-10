import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import type {
	ChangedFile,
	CommandError,
	CommitDetail,
	FileDiff,
} from "../ipc/bindings";
import {
	changedFileKey,
	CommitDetailEvents,
	CommitDetailMessage,
	formatCommitDateFull,
	formatCommitIsoDate,
	reflowCommitBody,
} from "./commit-detail-model";
import {
	CommitDetailPanelNoDeps,
	CopyCommitHash,
	LoadCommitDetail,
	LoadCommitFileDiff,
	ObserveDiffViewport,
} from "./commit-detail-panel";

function toBytes(value: string): Array<number> {
	return Array.from(new TextEncoder().encode(value));
}

const sampleHash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const parentOne = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const parentTwo = "cccccccccccccccccccccccccccccccccccccccc";

const sampleDetail: CommitDetail = {
	hash: sampleHash,
	parents: [parentOne, parentTwo],
	authorName: "Ada Lovelace",
	authorEmail: "ada@example.com",
	authorTimestamp: 1_733_600_000,
	message: "feat: merge branch\n\nSecond paragraph with details.",
	files: [
		{
			path: "src/added.ts",
			oldPath: null,
			pathBytes: toBytes("src/added.ts"),
			oldPathBytes: null,
			status: "added",
			isBinary: false,
			additions: 12,
			deletions: 0,
		},
		{
			path: "src/modified.ts",
			oldPath: null,
			pathBytes: toBytes("src/modified.ts"),
			oldPathBytes: null,
			status: "modified",
			isBinary: false,
			additions: 3,
			deletions: 1,
		},
		{
			path: "src/removed.ts",
			oldPath: null,
			pathBytes: toBytes("src/removed.ts"),
			oldPathBytes: null,
			status: "deleted",
			isBinary: false,
			additions: 0,
			deletions: 8,
		},
		{
			path: "src/new-name.ts",
			oldPath: "src/old-name.ts",
			pathBytes: toBytes("src/new-name.ts"),
			oldPathBytes: toBytes("src/old-name.ts"),
			status: "renamed",
			isBinary: false,
			additions: 2,
			deletions: 1,
		},
		{
			path: "assets/icon.png",
			oldPath: null,
			pathBytes: toBytes("assets/icon.png"),
			oldPathBytes: null,
			status: "added",
			isBinary: true,
			additions: null,
			deletions: null,
		},
	],
};

const sampleTextDiff: FileDiff = {
	path: "src/modified.ts",
	oldPath: null,
	status: "modified",
	isBinary: false,
	additions: 3,
	deletions: 1,
	oldMode: "100644",
	newMode: "100644",
	isTruncated: false,
	hunks: [
		{
			header: "@@ -1,2 +1,4 @@",
			oldStart: 1,
			oldCount: 2,
			newStart: 1,
			newCount: 4,
			lines: [
				{
					kind: "context",
					oldLine: 1,
					newLine: 1,
					text: "export const a = 1;",
				},
				{ kind: "deletion", oldLine: 2, newLine: null, text: "const b = 2;" },
				{ kind: "addition", oldLine: null, newLine: 2, text: "const b = 3;" },
				{ kind: "addition", oldLine: null, newLine: 3, text: "const c = 4;" },
				{ kind: "addition", oldLine: null, newLine: 4, text: "const d = 5;" },
			],
		},
	],
};

const sampleBinaryDiff: FileDiff = {
	path: "assets/icon.png",
	oldPath: null,
	status: "added",
	isBinary: true,
	additions: null,
	deletions: null,
	oldMode: null,
	newMode: "100644",
	isTruncated: false,
	hunks: [],
};

describe("CommitDetail model helpers", () => {
	it("produces collision-free keys for renames with colons and guards out-of-range dates", () => {
		const renameOne: ChangedFile = {
			path: "b:c",
			oldPath: "a",
			pathBytes: toBytes("b:c"),
			oldPathBytes: toBytes("a"),
			status: "renamed",
			isBinary: false,
			additions: 0,
			deletions: 0,
		};
		const renameTwo: ChangedFile = {
			path: "c",
			oldPath: "a:b",
			pathBytes: toBytes("c"),
			oldPathBytes: toBytes("a:b"),
			status: "renamed",
			isBinary: false,
			additions: 0,
			deletions: 0,
		};
		expect(changedFileKey(renameOne)).not.toBe(changedFileKey(renameTwo));
		expect(formatCommitIsoDate(8_640_000_000_001)).toBeNull();
		expect(formatCommitDateFull(8_640_000_000_001)).toBe("Unknown date");
	});

	it("reflows 72-column wrapped prose paragraphs while preserving fences, short breaks, lists, and trailers", () => {
		const raw = [
			"This first paragraph line reaches the git wrap limit",
			"around column fifty so it reflows cleanly.",
			"Follow-up short line stays separate.",
			"",
			"Long wrapped line mentioning a related issue reference",
			"#123 keeps reflowing inline.",
			"",
			"# Heading",
			"Body below heading.",
			"",
			"make clean",
			"make test",
			"",
			"~~~sh",
			"make clean",
			"make test",
			"~~~",
			"",
			"- item one",
			"- item two",
			"",
			"    indented code line",
			"",
			"```ts",
			"const a = 1;",
			"const b = 2;",
			"```",
			"",
			"Co-Authored-By: Ada Lovelace <ada@example.com>",
			"Signed-off-by: Grace Hopper <grace@example.com>",
		].join("\n");

		expect(reflowCommitBody(raw)).toBe(
			[
				"This first paragraph line reaches the git wrap limit around column fifty so it reflows cleanly.",
				"Follow-up short line stays separate.",
				"",
				"Long wrapped line mentioning a related issue reference #123 keeps reflowing inline.",
				"",
				"# Heading",
				"Body below heading.",
				"",
				"make clean",
				"make test",
				"",
				"~~~sh",
				"make clean",
				"make test",
				"~~~",
				"",
				"- item one",
				"- item two",
				"",
				"    indented code line",
				"",
				"```ts",
				"const a = 1;",
				"const b = 2;",
				"```",
				"",
				"Co-Authored-By: Ada Lovelace <ada@example.com>",
				"Signed-off-by: Grace Hopper <grace@example.com>",
			].join("\n"),
		);
	});
});

describe("CommitDetailPanel Story", () => {
	it.effect(
		"ignores stale file diff responses when the user switches files rapidly",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(CommitDetailPanelNoDeps, {
					repositoryId: "repo-1",
					commitHash: sampleHash,
					loadedCommitHashes: new Set([sampleHash, parentOne]),
				});

				const diffOne = LoadCommitFileDiff.make({
					repositoryId: "repo-1",
					commitHash: sampleHash,
					pathBytes: toBytes("src/modified.ts"),
					oldPathBytes: null,
					generation: 1,
				});
				const diffTwo = LoadCommitFileDiff.make({
					repositoryId: "repo-1",
					commitHash: sampleHash,
					pathBytes: toBytes("assets/icon.png"),
					oldPathBytes: null,
					generation: 2,
				});

				story
					.expectExact(
						LoadCommitDetail.make({
							repositoryId: "repo-1",
							commitHash: sampleHash,
							generation: 1,
						}),
					)
					.resolve(
						LoadCommitDetail,
						CommitDetailMessage.SucceededLoadDetail({
							detail: sampleDetail,
							generation: 1,
						}),
					)
					.send(
						CommitDetailMessage.ClickedFile({
							file: sampleDetail.files[1]!,
						}),
					)
					.expectExact(diffOne)
					.keepPending(diffOne)
					.send(
						CommitDetailMessage.ClickedFile({
							file: sampleDetail.files[4]!,
						}),
					)
					.expectExact(diffOne, diffTwo)
					// Stale generation 1 response resolves first and must be ignored; generation 2 wins.
					.resolve(
						diffOne,
						CommitDetailMessage.SucceededLoadFileDiff({
							diff: sampleTextDiff,
							generation: 1,
						}),
					)
					.resolve(
						diffTwo,
						CommitDetailMessage.SucceededLoadFileDiff({
							diff: sampleBinaryDiff,
							generation: 2,
						}),
					)
					.expectNone();

				expect(story.model.diff?.path).toBe("assets/icon.png");
				expect(story.model.diffPhase).toBe("ready");
			}),
	);

	it.effect(
		"ignores stale copy failures after a newer copy succeeds and allows retrying current failures",
		() =>
			Effect.gen(function* () {
				const story = yield* Story.make(CommitDetailPanelNoDeps, {
					repositoryId: "repo-1",
					commitHash: sampleHash,
					loadedCommitHashes: new Set([sampleHash, parentOne]),
				});

				const copyError: CommandError = {
					message: "Clipboard unavailable",
					output: "Clipboard unavailable",
					command: "clipboard.writeText",
					exitCode: null,
					failureClass: { kind: "Other" },
				};
				const copyOne = CopyCommitHash.make({
					hash: sampleHash,
					generation: 1,
				});
				const copyTwo = CopyCommitHash.make({
					hash: sampleHash,
					generation: 2,
				});

				story
					.expectExact(
						LoadCommitDetail.make({
							repositoryId: "repo-1",
							commitHash: sampleHash,
							generation: 1,
						}),
					)
					.resolve(
						LoadCommitDetail,
						CommitDetailMessage.SucceededLoadDetail({
							detail: sampleDetail,
							generation: 1,
						}),
					)
					.send(CommitDetailMessage.ClickedCopyHash())
					.expectExact(copyOne)
					.keepPending(copyOne)
					.send(CommitDetailMessage.ClickedCopyHash())
					.expectExact(copyOne, copyTwo)
					.resolve(
						copyTwo,
						CommitDetailMessage.SucceededCopyHash({ generation: 2 }),
					)
					.resolve(
						copyOne,
						CommitDetailMessage.FailedCopyHash({
							error: copyError,
							generation: 1,
						}),
					)
					.expectNone();

				expect(story.model.copyState).toBe("copied");
				expect(story.model.copyError).toBeNull();

				const copyThree = CopyCommitHash.make({
					hash: sampleHash,
					generation: 3,
				});
				const copyFour = CopyCommitHash.make({
					hash: sampleHash,
					generation: 4,
				});

				story
					.send(CommitDetailMessage.ClickedCopyHash())
					.expectExact(copyThree)
					.resolve(
						copyThree,
						CommitDetailMessage.FailedCopyHash({
							error: copyError,
							generation: 3,
						}),
					)
					.expectNone();

				expect(story.model.copyState).toBe("error");

				story
					.send(CommitDetailMessage.ClickedCopyHash())
					.expectExact(copyFour)
					.resolve(
						copyFour,
						CommitDetailMessage.SucceededCopyHash({ generation: 4 }),
					)
					.expectNone();

				expect(story.model.copyState).toBe("copied");
				expect(story.model.copyError).toBeNull();
			}),
	);
});

describe("CommitDetailPanel HtmlScene", () => {
	it.effect(
		"renders commit metadata, copy action, parent navigation, text diffs, and binary notice (AC-012, AC-013, AC-014, AC-085)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CommitDetailPanelNoDeps, {
					repositoryId: "repo-1",
					commitHash: sampleHash,
					// parentOne is loaded; parentTwo is outside loaded history.
					loadedCommitHashes: new Set([sampleHash, parentOne]),
				});

				scene
					.expect(HtmlLocator.role("status"))
					.toHaveText(`Loading commit ${sampleHash.slice(0, 7)}\u2026`)
					.expectExact(
						LoadCommitDetail.make({
							repositoryId: "repo-1",
							commitHash: sampleHash,
							generation: 1,
						}),
					)
					.resolve(
						LoadCommitDetail,
						CommitDetailMessage.SucceededLoadDetail({
							detail: sampleDetail,
							generation: 1,
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("heading", { name: "feat: merge branch" }))
					.toExist()
					.expect(Locator.text("Second paragraph with details."))
					.toExist()
					.expect(Locator.text("Ada Lovelace <ada@example.com>"))
					.toExist()
					.expect(Locator.attr("data-testid", "commit-full-hash"))
					.toHaveText(sampleHash)
					.expect(Locator.text("vs. first parent"))
					.toExist()
					.expect(
						Locator.and(
							HtmlLocator.role("button"),
							Locator.attr("data-parent-hash", parentOne),
						),
					)
					.toHaveText(parentOne)
					.expect(Locator.attr("data-parent-hash", parentTwo))
					.toHaveText(`${parentTwo} (outside loaded history)`)
					.expect(Locator.attr("data-file-status", "added"))
					.toExist()
					.expect(Locator.attr("data-file-status", "modified"))
					.toExist()
					.expect(Locator.attr("data-file-status", "deleted"))
					.toExist()
					.expect(Locator.attr("data-file-status", "renamed"))
					.toExist()
					.expect(Locator.text("src/old-name.ts \u2192 src/new-name.ts"))
					.toExist()
					// Pure additions/deletions omit misleading -0 / +0 counts.
					.expect(Locator.attr("data-file-path", "src/added.ts"))
					.toHaveText(/^\s*A\s*src\/added\.ts\s*\+12\s*$/u)
					.expect(Locator.attr("data-file-path", "src/removed.ts"))
					.toHaveText(/^\s*D\s*src\/removed\.ts\s*-8\s*$/u)
					// Copy full hash action (AC-012)
					.click(HtmlLocator.role("button", { name: "Copy full commit hash" }))
					.expectExact(CopyCommitHash.make({ hash: sampleHash, generation: 1 }))
					.resolve(
						CopyCommitHash,
						CommitDetailMessage.SucceededCopyHash({ generation: 1 }),
					)
					.expect(HtmlLocator.role("button", { name: "Copy full commit hash" }))
					.toHaveText("Copied")
					// Select changed text file (AC-013)
					.click(Locator.attr("data-file-path", "src/modified.ts"))
					.expectExact(
						LoadCommitFileDiff.make({
							repositoryId: "repo-1",
							commitHash: sampleHash,
							pathBytes: toBytes("src/modified.ts"),
							oldPathBytes: null,
							generation: 1,
						}),
					)
					.resolve(
						LoadCommitFileDiff,
						CommitDetailMessage.SucceededLoadFileDiff({
							diff: sampleTextDiff,
							generation: 1,
						}),
					)
					.mounted(ObserveDiffViewport, 300)
					.expect(HtmlLocator.role("region", { name: "Unified diff" }))
					.toHaveAttribute("tabindex", "0")
					.expect(Locator.text("@@ -1,2 +1,4 @@"))
					.toExist()
					.expect(Locator.text("const c = 4;"))
					.toExist()
					// Select binary file (AC-014)
					.click(Locator.attr("data-file-path", "assets/icon.png"))
					.expectExact(
						LoadCommitFileDiff.make({
							repositoryId: "repo-1",
							commitHash: sampleHash,
							pathBytes: toBytes("assets/icon.png"),
							oldPathBytes: null,
							generation: 2,
						}),
					)
					.resolve(
						LoadCommitFileDiff,
						CommitDetailMessage.SucceededLoadFileDiff({
							diff: sampleBinaryDiff,
							generation: 2,
						}),
					)
					.expect(Locator.text("Binary file \u2014 diff not shown."))
					.toExist()
					// Parent selection and close emit parent events
					.click(Locator.attr("data-parent-hash", parentOne))
					.emitted(CommitDetailEvents.SelectedParent({ hash: parentOne }))
					.click(HtmlLocator.role("button", { name: "Close commit detail" }))
					.emitted(CommitDetailEvents.RequestedClose());
			}),
	);

	it.effect(
		"renders root commit metadata with no parents, extreme date fallback, and all files added (AC-095)",
		() =>
			Effect.gen(function* () {
				const rootDetail: CommitDetail = {
					hash: parentOne,
					parents: [],
					authorName: "Grace Hopper",
					authorEmail: "grace@example.com",
					authorTimestamp: 8_640_000_000_001,
					message: "Initial commit",
					files: [
						{
							path: "README.md",
							oldPath: null,
							pathBytes: toBytes("README.md"),
							oldPathBytes: null,
							status: "added",
							isBinary: false,
							additions: 5,
							deletions: 0,
						},
					],
				};
				const scene = yield* HtmlScene.make(CommitDetailPanelNoDeps, {
					repositoryId: "repo-1",
					commitHash: parentOne,
					loadedCommitHashes: new Set([parentOne]),
				});

				scene
					.expectExact(
						LoadCommitDetail.make({
							repositoryId: "repo-1",
							commitHash: parentOne,
							generation: 1,
						}),
					)
					.resolve(
						LoadCommitDetail,
						CommitDetailMessage.SucceededLoadDetail({
							detail: rootDetail,
							generation: 1,
						}),
					)
					.expect(Locator.text("Unknown date"))
					.toExist()
					.expect(Locator.text("None (root commit)"))
					.toExist()
					.expect(Locator.attr("data-file-status", "added"))
					.toExist();
			}),
	);

	it.effect(
		"surfaces git errors in the detail panel and never retries automatically (AC-093)",
		() =>
			Effect.gen(function* () {
				const detailError: CommandError = {
					message: "fatal: unable to read tree deadbeef",
					output: "fatal: unable to read tree deadbeef",
					command: `git show ${sampleHash} --`,
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const diffError: CommandError = {
					message: "fatal: missing blob",
					output: "fatal: missing blob",
					command: `git diff-tree -p ${sampleHash} -- src/modified.ts`,
					exitCode: 128,
					failureClass: { kind: "Other" },
				};

				const scene = yield* HtmlScene.make(CommitDetailPanelNoDeps, {
					repositoryId: "repo-1",
					commitHash: sampleHash,
					loadedCommitHashes: new Set([sampleHash]),
				});

				scene
					.expectExact(
						LoadCommitDetail.make({
							repositoryId: "repo-1",
							commitHash: sampleHash,
							generation: 1,
						}),
					)
					.resolve(
						LoadCommitDetail,
						CommitDetailMessage.FailedLoadDetail({
							error: detailError,
							generation: 1,
						}),
					)
					// Must NOT run again automatically (AC-093).
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/fatal: unable to read tree deadbeef/u)
					// Explicit Retry works when user triggers it.
					.click(HtmlLocator.role("button", { name: "Retry" }))
					.expectExact(
						LoadCommitDetail.make({
							repositoryId: "repo-1",
							commitHash: sampleHash,
							generation: 2,
						}),
					)
					.resolve(
						LoadCommitDetail,
						CommitDetailMessage.SucceededLoadDetail({
							detail: sampleDetail,
							generation: 2,
						}),
					)
					// Now fail file diff and verify no automatic retry either.
					.click(Locator.attr("data-file-path", "src/modified.ts"))
					.expectExact(
						LoadCommitFileDiff.make({
							repositoryId: "repo-1",
							commitHash: sampleHash,
							pathBytes: toBytes("src/modified.ts"),
							oldPathBytes: null,
							generation: 1,
						}),
					)
					.resolve(
						LoadCommitFileDiff,
						CommitDetailMessage.FailedLoadFileDiff({
							error: diffError,
							generation: 1,
						}),
					)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/fatal: missing blob/u);
			}),
	);
});
