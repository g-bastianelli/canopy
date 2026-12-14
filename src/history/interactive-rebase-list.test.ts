import { describe, expect, it } from "@effect/vitest";
import type { InteractiveRebaseCommit } from "../ipc/bindings";
import {
	buildInteractiveRebaseEntries,
	countResultingCommits,
	createInteractiveRebaseList,
	describeRowCombineMetadata,
	moveInteractiveRebaseRow,
	reorderInteractiveRebaseRow,
	setInteractiveRebaseAction,
	setRewordMessage,
	setSquashMessage,
	validateInteractiveRebaseList,
} from "./interactive-rebase-list";

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);
const C4 = "4".repeat(40);

const SAMPLE_COMMITS: ReadonlyArray<InteractiveRebaseCommit> = [
	{
		oid: C1,
		shortOid: "1111111",
		subject: "First commit",
		message: "First commit\n\nBody of first",
		authorName: "Ada Lovelace",
	},
	{
		oid: C2,
		shortOid: "2222222",
		subject: "Second commit",
		message: "Second commit",
		authorName: "Ada Lovelace",
	},
	{
		oid: C3,
		shortOid: "3333333",
		subject: "Third commit",
		message: "Third commit\n\nDetails of third",
		authorName: "Ada Lovelace",
	},
	{
		oid: C4,
		shortOid: "4444444",
		subject: "Fourth commit",
		message: "Fourth commit",
		authorName: "Ada Lovelace",
	},
];

describe("interactive-rebase-list", () => {
	it("initializes commits oldest-first with pick actions and supports reordering (AC-058)", () => {
		let state = createInteractiveRebaseList(SAMPLE_COMMITS);
		expect(state.rows.map((row) => row.oid)).toEqual([C1, C2, C3, C4]);
		expect(state.rows.every((row) => row.action === "pick")).toBe(true);
		expect(validateInteractiveRebaseList(state)).toBeNull();
		expect(countResultingCommits(state)).toBe(4);

		// Moving top up or bottom down is a no-op.
		expect(moveInteractiveRebaseRow(state, 0, "up")).toBe(state);
		expect(moveInteractiveRebaseRow(state, 3, "down")).toBe(state);

		// Move C3 up to index 1, then C1 down to index 1.
		state = moveInteractiveRebaseRow(state, 2, "up");
		expect(state.rows.map((row) => row.oid)).toEqual([C1, C3, C2, C4]);
		state = reorderInteractiveRebaseRow(state, 3, 0);
		expect(state.rows.map((row) => row.oid)).toEqual([C4, C1, C3, C2]);
	});

	it("prefills squash messages in list order, updates on reorder while unedited, and preserves edited text (AC-090)", () => {
		let state = createInteractiveRebaseList(SAMPLE_COMMITS);

		// Squash C2 into C1 -> prefills C1 + C2 in list order.
		state = setInteractiveRebaseAction(state, C2, "squash");
		expect(state.squashMessagesByAnchor[C1]?.prefill).toBe(
			"First commit\n\nBody of first\n\nSecond commit",
		);
		expect(state.squashMessagesByAnchor[C1]?.message).toBe(
			"First commit\n\nBody of first\n\nSecond commit",
		);

		// Also squash C3 into the same combined commit -> prefills C1 + C2 + C3 in list order.
		state = setInteractiveRebaseAction(state, C3, "squash");
		expect(state.squashMessagesByAnchor[C1]?.prefill).toBe(
			"First commit\n\nBody of first\n\nSecond commit\n\nThird commit\n\nDetails of third",
		);
		const metaBeforeSwap = describeRowCombineMetadata(state);
		expect(metaBeforeSwap.get(C2)?.isIntermediateSquash).toBe(true);
		expect(metaBeforeSwap.get(C2)?.isSquashHost).toBe(false);
		expect(metaBeforeSwap.get(C3)?.isSquashHost).toBe(true);
		expect(metaBeforeSwap.get(C3)?.combinedCommitCount).toBe(3);

		// Swap C2 and C3 while unedited -> prefill updates to C1 + C3 + C2 order!
		state = moveInteractiveRebaseRow(state, 2, "up");
		expect(state.rows.map((row) => row.oid)).toEqual([C1, C3, C2, C4]);
		expect(state.squashMessagesByAnchor[C1]?.message).toBe(
			"First commit\n\nBody of first\n\nThird commit\n\nDetails of third\n\nSecond commit",
		);

		// Edit the combined message -> preserved even when unrelated C4 changes or moves.
		state = setSquashMessage(state, C1, "Edited combined message");
		state = setInteractiveRebaseAction(state, C4, "fixup");
		expect(state.squashMessagesByAnchor[C1]?.message).toBe(
			"Edited combined message",
		);

		// Resulting entries emit the edited message on the last squash row (C2) and null on intermediate (C3).
		expect(buildInteractiveRebaseEntries(state)).toEqual([
			{ oid: C1, action: "pick", message: null },
			{ oid: C3, action: "squash", message: null },
			{ oid: C2, action: "squash", message: "Edited combined message" },
			{ oid: C4, action: "fixup", message: null },
		]);
		expect(countResultingCommits(state)).toBe(1);
	});

	it("excludes drop and fixup messages from squash prefills and allows drop between pick and squash", () => {
		let state = createInteractiveRebaseList(SAMPLE_COMMITS);
		state = setInteractiveRebaseAction(state, C2, "drop");
		state = setInteractiveRebaseAction(state, C3, "squash");
		state = setInteractiveRebaseAction(state, C4, "fixup");

		expect(validateInteractiveRebaseList(state)).toBeNull();
		expect(state.squashMessagesByAnchor[C1]?.prefill).toBe(
			"First commit\n\nBody of first\n\nThird commit\n\nDetails of third",
		);
		expect(countResultingCommits(state)).toBe(1);
	});

	it("blocks starting when the first entry is squash or fixup or when all earlier commits are dropped (AC-088)", () => {
		const initial = createInteractiveRebaseList(SAMPLE_COMMITS);

		const firstSquash = setInteractiveRebaseAction(initial, C1, "squash");
		expect(validateInteractiveRebaseList(firstSquash)).toBe(
			"The first commit has no earlier commit to be combined with.",
		);

		const firstFixup = setInteractiveRebaseAction(initial, C1, "fixup");
		expect(validateInteractiveRebaseList(firstFixup)).toBe(
			"The first commit has no earlier commit to be combined with.",
		);

		// Moving a squash row into slot 0 also triggers the first-entry rule.
		let movedSquash = setInteractiveRebaseAction(initial, C2, "squash");
		movedSquash = moveInteractiveRebaseRow(movedSquash, 1, "up");
		expect(validateInteractiveRebaseList(movedSquash)).toBe(
			"The first commit has no earlier commit to be combined with.",
		);

		// Drop followed by squash/fixup also blocks starting.
		let dropThenSquash = setInteractiveRebaseAction(initial, C1, "drop");
		dropThenSquash = setInteractiveRebaseAction(dropThenSquash, C2, "squash");
		expect(validateInteractiveRebaseList(dropThenSquash)).toBe(
			"Cannot combine a commit when every earlier commit is dropped.",
		);
	});

	it("validates non-empty reword and squash messages and feeds reword edits into unedited squash prefills", () => {
		let state = createInteractiveRebaseList(SAMPLE_COMMITS.slice(0, 2));
		state = setInteractiveRebaseAction(state, C1, "reword");
		state = setRewordMessage(state, C1, "   ");
		expect(validateInteractiveRebaseList(state)).toBe(
			"Enter a commit message for every reword entry.",
		);

		state = setRewordMessage(state, C1, "Reworded first");
		expect(validateInteractiveRebaseList(state)).toBeNull();

		state = setInteractiveRebaseAction(state, C2, "squash");
		expect(state.squashMessagesByAnchor[C1]?.prefill).toBe(
			"Reworded first\n\nSecond commit",
		);

		state = setSquashMessage(state, C1, "\n  \n");
		expect(validateInteractiveRebaseList(state)).toBe(
			"Enter a commit message for every combined squash commit.",
		);
	});
});
