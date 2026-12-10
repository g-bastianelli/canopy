import { Schema } from "effect";
import type { GraphCommit } from "../ipc/bindings";
import type { GraphLayoutRow } from "./lane-layout";

export const RowNavDirection = Schema.Literals([
	"prev",
	"next",
	"first",
	"last",
]);
export type RowNavDirection = typeof RowNavDirection.Type;

const STICKY_HEADER_HEIGHT = 26;
const ROW_HEIGHT_PX = 30;

function computeScrollTopForRowIndex(
	targetIndex: number,
	scrollTop: number,
	viewportHeight: number,
): number {
	const rowTop = targetIndex * ROW_HEIGHT_PX;
	const rowBottom = rowTop + ROW_HEIGHT_PX;
	const visibleContentHeight = Math.max(
		ROW_HEIGHT_PX,
		viewportHeight - STICKY_HEADER_HEIGHT,
	);
	let nextScrollTop = scrollTop;
	if (rowTop < scrollTop) {
		nextScrollTop = rowTop;
	} else if (rowBottom > scrollTop + visibleContentHeight) {
		nextScrollTop = rowBottom - visibleContentHeight;
	}
	return Math.max(0, nextScrollTop);
}

export function resolveSelectedCommitHash(model: {
	readonly data: {
		readonly rows: ReadonlyArray<GraphLayoutRow<GraphCommit>>;
	} | null;
	readonly selectedRowId: string | null;
}): string | null {
	if (model.data === null || model.selectedRowId === null) {
		return null;
	}
	const row = model.data.rows.find(
		(candidate) => candidate.id === model.selectedRowId,
	);
	if (row === undefined || row.node.kind !== "commit") {
		return null;
	}
	return row.node.commit.hash;
}

export function resolveCommitHashSelection(
	rows: ReadonlyArray<GraphLayoutRow<GraphCommit>>,
	commitHash: string,
	scrollTop: number,
	viewportHeight: number,
): { readonly rowId: string; readonly scrollTop: number } | null {
	const targetIndex = rows.findIndex(
		(row) => row.node.kind === "commit" && row.node.commit.hash === commitHash,
	);
	if (targetIndex === -1) {
		return null;
	}
	const targetRow = rows[targetIndex];
	if (targetRow === undefined) {
		return null;
	}
	return {
		rowId: targetRow.id,
		scrollTop: computeScrollTopForRowIndex(
			targetIndex,
			scrollTop,
			viewportHeight,
		),
	};
}

export function resolveRowNavSelection(
	rows: ReadonlyArray<GraphLayoutRow<GraphCommit>>,
	selectedRowId: string | null,
	direction: RowNavDirection,
	scrollTop: number,
	viewportHeight: number,
): { readonly rowId: string; readonly scrollTop: number } | null {
	const targetId = resolveRowNavTarget(rows, selectedRowId, direction);
	if (targetId === null) {
		return null;
	}
	const targetIndex = rows.findIndex((row) => row.id === targetId);
	if (targetIndex === -1) {
		return null;
	}
	return {
		rowId: targetId,
		scrollTop: computeScrollTopForRowIndex(
			targetIndex,
			scrollTop,
			viewportHeight,
		),
	};
}

function assertNeverDirection(value: never): never {
	throw new Error(
		`Unexpected row navigation direction: ${JSON.stringify(value)}`,
	);
}

function resolveRowNavTarget(
	rows: ReadonlyArray<GraphLayoutRow<GraphCommit>>,
	selectedRowId: string | null,
	direction: RowNavDirection,
): string | null {
	const firstRow = rows[0];
	const lastRow = rows.at(-1);
	if (firstRow === undefined || lastRow === undefined) {
		return null;
	}
	const currentIndex =
		selectedRowId === null
			? -1
			: rows.findIndex((row) => row.id === selectedRowId);

	switch (direction) {
		case "first": {
			return firstRow.id;
		}
		case "last": {
			return lastRow.id;
		}
		case "prev": {
			const target = currentIndex <= 0 ? firstRow : rows[currentIndex - 1];
			return target !== undefined ? target.id : firstRow.id;
		}
		case "next": {
			if (currentIndex === -1) {
				return firstRow.id;
			}
			const nextRow = rows[Math.min(rows.length - 1, currentIndex + 1)];
			return nextRow !== undefined ? nextRow.id : lastRow.id;
		}
		default: {
			return assertNeverDirection(direction);
		}
	}
}
