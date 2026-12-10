import { GRAPH_ROW_HEIGHT } from "./graph-svg";

export const DEFAULT_VIEWPORT_HEIGHT = 720;
const DEFAULT_OVERSCAN_ROWS = 8;

export interface VisibleRowRange {
	readonly startIndex: number;
	readonly endIndex: number;
	readonly totalHeight: number;
}

export interface NextPageTriggerInput {
	readonly totalRows: number;
	readonly scrollTop: number;
	readonly viewportHeight: number;
	readonly hasMore: boolean;
	readonly nextOffset: number | null;
	readonly loadingNextPage: boolean;
	readonly hasNextPageError: boolean;
}

export function computeVisibleRange(
	totalRows: number,
	scrollTop: number,
	viewportHeight: number,
	overscan: number = DEFAULT_OVERSCAN_ROWS,
): VisibleRowRange {
	if (totalRows <= 0) {
		return { startIndex: 0, endIndex: 0, totalHeight: 0 };
	}
	const safeScrollTop = Math.max(0, scrollTop);
	const safeViewportHeight = Math.max(GRAPH_ROW_HEIGHT, viewportHeight);
	const rawStart = Math.floor(safeScrollTop / GRAPH_ROW_HEIGHT);
	const rawEnd = Math.ceil(
		(safeScrollTop + safeViewportHeight) / GRAPH_ROW_HEIGHT,
	);
	const startIndex = Math.max(0, rawStart - overscan);
	const endIndex = Math.min(totalRows, rawEnd + overscan);
	return {
		startIndex,
		endIndex,
		totalHeight: totalRows * GRAPH_ROW_HEIGHT,
	};
}

/**
 * Requests the next page when the last loaded row comes within one screen
 * (one viewport height) of the bottom of the viewport (D12, AC-011).
 */
export function shouldLoadNextPage(input: NextPageTriggerInput): boolean {
	if (
		!input.hasMore ||
		input.nextOffset === null ||
		input.loadingNextPage ||
		input.hasNextPageError
	) {
		return false;
	}
	const totalHeight = input.totalRows * GRAPH_ROW_HEIGHT;
	const safeViewportHeight = Math.max(GRAPH_ROW_HEIGHT, input.viewportHeight);
	const safeScrollTop = Math.max(0, input.scrollTop);
	const viewportBottom = safeScrollTop + safeViewportHeight;
	return totalHeight - viewportBottom <= safeViewportHeight;
}
