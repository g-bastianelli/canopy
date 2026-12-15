import { describe, expect, it } from "vitest";
import type { WorkingCopyEntry, WorkingCopyStatus } from "../ipc/bindings";
import {
	buildWorkingCopyVirtualNode,
	describeWorkingCopyChangeType,
	EMPTY_WORKING_COPY_STATUS,
	formatWorkingCopyRowLabel,
	partitionWorkingCopyEntries,
	workingCopyAnchor,
	workingCopyEntryKey,
} from "./working-copy-node";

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

describe("working-copy-node", () => {
	it("returns null when the working copy is clean (AC-017)", () => {
		expect(
			buildWorkingCopyVirtualNode(
				{
					kind: "branch",
					name: "main",
					refName: "refs/heads/main",
					commit: "aaaa",
					isLossyName: false,
				},
				EMPTY_WORKING_COPY_STATUS,
			),
		).toBeNull();
	});

	it("anchors the working-copy node to HEAD for branch, detached, and unborn states", () => {
		const status: WorkingCopyStatus = {
			entries: [makeEntry("a.ts", "unstaged", "modified")],
			changedFileCount: 1,
			operation: "none",
			operationIdentity: null,
			canSkipOperation: false,
		};

		expect(
			buildWorkingCopyVirtualNode(
				{
					kind: "branch",
					name: "main",
					refName: "refs/heads/main",
					commit: "1111",
					isLossyName: false,
				},
				status,
			),
		).toEqual({ parentCommitHash: "1111", changedFileCount: 1 });

		expect(
			buildWorkingCopyVirtualNode({ kind: "detached", commit: "2222" }, status),
		).toEqual({ parentCommitHash: "2222", changedFileCount: 1 });

		expect(
			buildWorkingCopyVirtualNode(
				{ kind: "unborn", name: "main", refName: "refs/heads/main" },
				status,
			),
		).toEqual({ parentCommitHash: null, changedFileCount: 1 });
	});

	it("formats singular and plural working-copy labels", () => {
		expect(formatWorkingCopyRowLabel(1)).toBe("Working copy · 1 changed file");
		expect(formatWorkingCopyRowLabel(4)).toBe("Working copy · 4 changed files");
	});

	it("partitions unstaged and staged entries while keeping both sides for partially staged files", () => {
		const entries = [
			makeEntry("src/a.ts", "staged", "modified"),
			makeEntry("src/a.ts", "unstaged", "modified"),
			makeEntry("src/new.ts", "unstaged", "untracked"),
			makeEntry("src/renamed.ts", "staged", "renamed", {
				oldPath: "src/old.ts",
			}),
		];

		const partitioned = partitionWorkingCopyEntries(entries);
		expect(partitioned.unstaged.map((entry) => entry.path)).toEqual([
			"src/a.ts",
			"src/new.ts",
		]);
		expect(partitioned.staged.map((entry) => entry.path)).toEqual([
			"src/a.ts",
			"src/renamed.ts",
		]);
		const staged = makeEntry("src/a.ts", "staged", "modified");
		expect(workingCopyEntryKey(staged)).not.toBe(
			workingCopyEntryKey({ ...staged, side: "unstaged" }),
		);

		const badOne = makeEntry("bad\uFFFD.txt", "unstaged", "untracked", {
			pathBytes: [0x62, 0x61, 0x64, 0xff, 0x2e, 0x74, 0x78, 0x74],
		});
		const badTwo = makeEntry("bad\uFFFD.txt", "unstaged", "untracked", {
			pathBytes: [0x62, 0x61, 0x64, 0xfe, 0x2e, 0x74, 0x78, 0x74],
		});
		expect(workingCopyEntryKey(badOne)).not.toBe(workingCopyEntryKey(badTwo));
	});

	it("keeps the staged path anchored across a partial unstage of a deletion", () => {
		const entry = makeEntry("a.ts", "staged", "deleted");
		const modified = makeEntry("a.ts", "staged", "modified");
		expect(workingCopyAnchor(entry)).toBe(workingCopyAnchor(modified));
		expect(workingCopyEntryKey(entry)).not.toBe(workingCopyEntryKey(modified));
		expect(workingCopyAnchor(entry)).not.toBe(
			workingCopyAnchor({ ...entry, side: "unstaged" }),
		);
	});

	it("invalidates the file identity when rename bytes or change type differ", () => {
		const entry = makeEntry("new", "staged", "renamed", {
			oldPath: "bad�",
			oldPathBytes: [98, 97, 100, 255],
		});
		expect(workingCopyEntryKey(entry)).not.toBe(
			workingCopyEntryKey({ ...entry, oldPathBytes: [98, 97, 100, 254] }),
		);
		expect(workingCopyEntryKey(entry)).not.toBe(
			workingCopyEntryKey({ ...entry, changeType: "copied" }),
		);
	});

	it("maps every WorkingCopyChangeType to a badge code and human label", () => {
		expect(describeWorkingCopyChangeType("added").code).toBe("A");
		expect(describeWorkingCopyChangeType("modified").code).toBe("M");
		expect(describeWorkingCopyChangeType("deleted").code).toBe("D");
		expect(describeWorkingCopyChangeType("renamed").code).toBe("R");
		expect(describeWorkingCopyChangeType("copied").code).toBe("C");
		expect(describeWorkingCopyChangeType("typeChanged").code).toBe("T");
		expect(describeWorkingCopyChangeType("untracked").code).toBe("U");
		expect(describeWorkingCopyChangeType("conflicted").code).toBe("!");
	});
});
