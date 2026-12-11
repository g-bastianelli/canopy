import { type DiffRow, diffLineKey } from "../commit-detail";
import type { DiffLineRef } from "../ipc/bindings";

function isSelectableDiffRow(row: DiffRow): boolean {
	return (
		row.kind === "line" &&
		(row.line.kind === "addition" || row.line.kind === "deletion")
	);
}

function orderedSelectableKeys(rows: ReadonlyArray<DiffRow>): Array<string> {
	const keys: Array<string> = [];
	for (const row of rows) {
		if (row.kind === "line" && isSelectableDiffRow(row)) {
			keys.push(diffLineKey(row.hunkIndex, row.lineIndex));
		}
	}
	return keys;
}

export function toggleDiffLineSelection(
	selectedKeys: ReadonlyArray<string>,
	anchorKey: string | null,
	rows: ReadonlyArray<DiffRow>,
	hunkIndex: number,
	lineIndex: number,
	shiftKey: boolean,
): {
	readonly selectedKeys: ReadonlyArray<string>;
	readonly anchorKey: string | null;
} {
	const targetKey = diffLineKey(hunkIndex, lineIndex);
	const selectableKeys = orderedSelectableKeys(rows);
	const targetPos = selectableKeys.indexOf(targetKey);
	if (targetPos < 0) {
		return { selectedKeys, anchorKey };
	}

	const nextSet = new Set(selectedKeys);
	if (shiftKey && anchorKey !== null) {
		const anchorPos = selectableKeys.indexOf(anchorKey);
		if (anchorPos >= 0) {
			const start = Math.min(anchorPos, targetPos);
			const end = Math.max(anchorPos, targetPos);
			for (const key of selectableKeys.slice(start, end + 1)) {
				nextSet.add(key);
			}
			return {
				selectedKeys: selectableKeys.filter((key) => nextSet.has(key)),
				anchorKey,
			};
		}
	}

	if (nextSet.has(targetKey)) {
		nextSet.delete(targetKey);
	} else {
		nextSet.add(targetKey);
	}

	return {
		selectedKeys: selectableKeys.filter((key) => nextSet.has(key)),
		anchorKey: targetKey,
	};
}

export function selectedKeysToDiffLineRefs(
	selectedKeys: ReadonlyArray<string>,
	rows: ReadonlyArray<DiffRow>,
): ReadonlyArray<DiffLineRef> {
	const selectedSet = new Set(selectedKeys);
	const refs: Array<DiffLineRef> = [];
	for (const row of rows) {
		if (row.kind !== "line" || !isSelectableDiffRow(row)) {
			continue;
		}
		if (selectedSet.has(diffLineKey(row.hunkIndex, row.lineIndex))) {
			refs.push({ hunkIndex: row.hunkIndex, lineIndex: row.lineIndex });
		}
	}
	return refs;
}
