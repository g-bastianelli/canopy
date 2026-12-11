import { describe, expect, it } from "vitest";
import {
	appendGraphLayoutPage,
	computeGraphLayout,
	type LayoutCommitInput,
} from "./lane-layout";

function commit(
	hash: string,
	...parents: ReadonlyArray<string>
): LayoutCommitInput {
	return { hash, parents };
}

describe("computeGraphLayout", () => {
	it("matches the prototype selftest lane assignment exactly", () => {
		// E branches from B; D merges C into B; B and C branch from A.
		const commits = [
			commit("E", "B"),
			commit("D", "B", "C"),
			commit("C", "A"),
			commit("B", "A"),
			commit("A"),
		];

		const result = computeGraphLayout(commits);

		expect(result.rows.map((row) => row.col)).toEqual([0, 1, 2, 0, 0]);
		expect(result.rows[3]?.before).toEqual(["B", "B", "A"]);
		expect(result.rows[4]?.before).toEqual(["A", null, "A"]);
		expect(result.rows[4]?.after).toEqual([]);
		expect(result.endLanes).toEqual([]);
		expect(result.maxLanes).toBe(3);
	});

	it("handles octopus merges with three parents", () => {
		const commits = [
			commit("M", "P1", "P2", "P3"),
			commit("P3", "R"),
			commit("P2", "R"),
			commit("P1", "R"),
			commit("R"),
		];

		const result = computeGraphLayout(commits);

		expect(result.rows.map((row) => row.col)).toEqual([0, 2, 1, 0, 0]);
		expect(result.rows[0]?.after).toEqual(["P1", "P2", "P3"]);
		expect(result.endLanes).toEqual([]);
		expect(result.maxLanes).toBe(3);
	});

	it("lays out disjoint histories with multiple roots", () => {
		const commits = [
			commit("B2", "B1"),
			commit("A2", "A1"),
			commit("B1"),
			commit("A1"),
		];

		const result = computeGraphLayout(commits);

		expect(result.rows.map((row) => row.col)).toEqual([0, 1, 0, 1]);
		expect(result.rows[2]?.after).toEqual([null, "A1"]);
		expect(result.rows[3]?.after).toEqual([]);
		expect(result.endLanes).toEqual([]);
	});

	it("continues lanes identically across paged history boundaries", () => {
		const commits = [
			commit("E", "B"),
			commit("D", "B", "C"),
			commit("C", "A"),
			commit("B", "A"),
			commit("A"),
		];

		const singlePass = computeGraphLayout(commits);
		const pageOne = computeGraphLayout(commits.slice(0, 2));
		const combined = appendGraphLayoutPage(pageOne, commits.slice(2));

		expect(combined.rows).toEqual(singlePass.rows);
		expect(combined.endLanes).toEqual(singlePass.endLanes);
		expect(combined.maxLanes).toBe(singlePass.maxLanes);
	});

	it("places the working-copy node alone on an empty unborn repository (AC-086)", () => {
		const result = computeGraphLayout([], {
			workingCopy: { parentCommitHash: null, changedFileCount: 3 },
		});

		expect(result.rows).toEqual([
			{
				rowIndex: 0,
				id: "working-copy",
				node: {
					kind: "workingCopy",
					parentCommitHash: null,
					changedFileCount: 3,
				},
				col: 0,
				before: [],
				after: [],
				parents: [],
			},
		]);
		expect(result.endLanes).toEqual([]);
		expect(result.maxLanes).toBe(1);
	});

	it("places the working-copy node directly above a branch-tip HEAD in its lane", () => {
		const commits = [commit("B", "A"), commit("A")];

		const result = computeGraphLayout(commits, {
			workingCopy: { parentCommitHash: "B", changedFileCount: 2 },
		});

		expect(result.rows.map((row) => [row.id, row.col])).toEqual([
			["working-copy", 0],
			["B", 0],
			["A", 0],
		]);
		expect(result.rows[0]?.before).toEqual([]);
		expect(result.rows[0]?.after).toEqual(["B"]);
		expect(result.rows[1]?.before).toEqual(["B"]);
	});

	it("places the working-copy node in HEAD's existing lane when HEAD is non-tip", () => {
		const commits = [commit("C", "B"), commit("B", "A"), commit("A")];

		const result = computeGraphLayout(commits, {
			workingCopy: { parentCommitHash: "B", changedFileCount: 1 },
		});

		expect(result.rows.map((row) => [row.id, row.col])).toEqual([
			["C", 0],
			["working-copy", 0],
			["B", 0],
			["A", 0],
		]);
		expect(result.rows[1]?.before).toEqual(["B"]);
		expect(result.rows[1]?.after).toEqual(["B"]);
	});

	it("places stash nodes like branch tips whose parent is their base commit (D11)", () => {
		const commits = [commit("C", "B"), commit("B", "A"), commit("A")];

		const result = computeGraphLayout(commits, {
			workingCopy: { parentCommitHash: "B", changedFileCount: 1 },
			stashes: [
				{
					id: "stash@{0}",
					baseCommitHash: "B",
					message: "WIP on B",
					timestamp: 1_733_600_100,
				},
				{
					id: "stash@{1}",
					baseCommitHash: "B",
					message: "Older WIP on B",
					timestamp: 1_733_600_050,
				},
			],
		});

		expect(result.rows.map((row) => [row.id, row.col])).toEqual([
			["C", 0],
			["stash:stash@{0}", 1],
			["stash:stash@{1}", 2],
			["working-copy", 0],
			["B", 0],
			["A", 0],
		]);
		expect(result.rows[4]?.before).toEqual(["B", "B", "B"]);
		expect(result.rows[4]?.after).toEqual(["A"]);
	});

	it("places stashes before working-copy even when HEAD is a branch tip", () => {
		const commits = [commit("H", "A"), commit("A")];

		const result = computeGraphLayout(commits, {
			workingCopy: { parentCommitHash: "H", changedFileCount: 1 },
			stashes: [
				{
					id: "stash@{0}",
					baseCommitHash: "H",
					message: "WIP on H",
					timestamp: 100,
				},
			],
		});

		expect(result.rows.map((row) => [row.id, row.col])).toEqual([
			["stash:stash@{0}", 1],
			["working-copy", 0],
			["H", 0],
			["A", 0],
		]);
		expect(result.rows[0]?.before).toEqual([]);
		expect(result.rows[0]?.after).toEqual([null, "H"]);
		expect(result.rows[1]?.before).toEqual([null, "H"]);
		expect(result.rows[1]?.after).toEqual(["H", "H"]);
	});

	it("keeps stashes off HEAD's incoming lane when a left lane is free", () => {
		const commits = [commit("H", "A"), commit("A")];
		const result = computeGraphLayout(commits, {
			initialLanes: [null, "H"],
			workingCopy: { parentCommitHash: "H", changedFileCount: 1 },
			stashes: [
				{
					id: "stash@{0}",
					baseCommitHash: "H",
					message: "WIP on H",
					timestamp: 100,
				},
			],
		});

		expect(result.rows.map((row) => [row.id, row.col])).toEqual([
			["stash:stash@{0}", 2],
			["working-copy", 1],
			["H", 1],
			["A", 1],
		]);
		expect(result.rows[0]?.after).toEqual([null, "H", "H"]);
		expect(result.rows[1]?.before).toEqual([null, "H", "H"]);
		expect(result.rows[1]?.after).toEqual([null, "H", "H"]);
	});

	it("attaches stashes to the page containing their base commit", () => {
		const commits = [commit("C", "B"), commit("B", "A"), commit("A")];
		const stashes = [
			{
				id: "stash@{0}",
				baseCommitHash: "A",
				message: "WIP on A",
				timestamp: 1_733_600_000,
			},
		];

		const pageOne = computeGraphLayout(commits.slice(0, 2), { stashes });
		expect(pageOne.rows.map((row) => row.id)).toEqual(["C", "B"]);

		const combined = appendGraphLayoutPage(pageOne, commits.slice(2), {
			stashes,
		});
		expect(combined.rows.map((row) => [row.id, row.col])).toEqual([
			["C", 0],
			["B", 0],
			["stash:stash@{0}", 1],
			["A", 0],
		]);
	});

	it("places working-copy directly above HEAD on a side branch below newer commits", () => {
		const commits = [
			commit("M2", "M1"),
			commit("M1", "R"),
			commit("F2", "F1"),
			commit("F1", "R"),
			commit("R"),
		];

		const result = computeGraphLayout(commits, {
			workingCopy: { parentCommitHash: "F2", changedFileCount: 3 },
		});

		expect(result.rows.map((row) => [row.id, row.col])).toEqual([
			["M2", 0],
			["M1", 0],
			["working-copy", 1],
			["F2", 1],
			["F1", 1],
			["R", 0],
		]);
		expect(result.rows[2]?.after).toEqual(["R", "F2"]);
		expect(result.rows[3]?.before).toEqual(["R", "F2"]);
	});

	it("places working-copy when HEAD is reached on a later history page", () => {
		const commits = [
			commit("M2", "M1"),
			commit("M1", "R"),
			commit("H", "R"),
			commit("R"),
		];
		const workingCopy = { parentCommitHash: "H", changedFileCount: 2 };

		const pageOne = computeGraphLayout(commits.slice(0, 2), { workingCopy });
		expect(pageOne.rows.map((row) => row.id)).toEqual(["M2", "M1"]);

		const combined = appendGraphLayoutPage(pageOne, commits.slice(2), {
			workingCopy,
		});
		expect(combined.rows.map((row) => [row.id, row.col])).toEqual([
			["M2", 0],
			["M1", 0],
			["working-copy", 1],
			["H", 1],
			["R", 0],
		]);
	});

	it("places a parentless unborn working-copy node even when other branches exist", () => {
		const commits = [commit("A")];

		const result = computeGraphLayout(commits, {
			workingCopy: { parentCommitHash: null, changedFileCount: 1 },
		});

		expect(result.rows.map((row) => [row.id, row.col])).toEqual([
			["working-copy", 0],
			["A", 0],
		]);
	});
});
