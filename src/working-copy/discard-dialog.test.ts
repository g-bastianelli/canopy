import { describe, expect, it } from "vitest";
import { summarizePendingDiscard } from "./discard-dialog";
import type { DiscardTargetItem } from "./working-copy-panel-model";

function targetItem(
	path: string,
	kind: DiscardTargetItem["kind"],
): DiscardTargetItem {
	return {
		path,
		pathBytes: Array.from(new TextEncoder().encode(path)),
		kind,
	};
}

describe("summarizePendingDiscard", () => {
	it("formats single tracked file confirmation with 0 untracked count", () => {
		const summary = summarizePendingDiscard({
			mode: "single",
			targets: [targetItem("src/app.ts", "tracked")],
			hasConflictedExcluded: false,
		});

		expect(summary.title).toBe("Discard unstaged changes to 1 file?");
		expect(summary.confirmLabel).toBe("Discard");
		expect(summary.trackedCount).toBe(1);
		expect(summary.untrackedCount).toBe(0);
		expect(summary.untrackedSummary).toBe("0 untracked files will be deleted.");
		expect(summary.trackedSummary).toBe(
			"1 tracked file will return to its index version. Staged changes are kept.",
		);
		expect(summary.remainingCount).toBe(0);
	});

	it("formats single untracked file confirmation with 1 untracked deletion", () => {
		const summary = summarizePendingDiscard({
			mode: "single",
			targets: [targetItem("notes/todo.md", "untracked")],
			hasConflictedExcluded: false,
		});

		expect(summary.title).toBe("Discard unstaged changes to 1 file?");
		expect(summary.untrackedCount).toBe(1);
		expect(summary.untrackedSummary).toContain(
			"1 untracked file will be permanently deleted",
		);
		expect(summary.trackedSummary).toBeNull();
	});

	it("formats mixed multi-file discard all with truncation summary", () => {
		const targets: ReadonlyArray<DiscardTargetItem> = [
			targetItem("a.ts", "tracked"),
			targetItem("b.ts", "tracked"),
			targetItem("c.ts", "untracked"),
			targetItem("d.ts", "untracked"),
			targetItem("e.ts", "tracked"),
			targetItem("f.ts", "untracked"),
			targetItem("g.ts", "tracked"),
		];
		const summary = summarizePendingDiscard({
			mode: "all",
			targets,
			hasConflictedExcluded: true,
		});

		expect(summary.title).toBe("Discard all 7 unstaged files?");
		expect(summary.confirmLabel).toBe("Discard all");
		expect(summary.trackedCount).toBe(4);
		expect(summary.untrackedCount).toBe(3);
		expect(summary.untrackedSummary).toContain(
			"3 untracked files will be permanently deleted",
		);
		expect(summary.visibleTargets).toHaveLength(5);
		expect(summary.remainingCount).toBe(2);
	});
});
