const GRAPH_TIMING_MARKS = {
	openTabStart: "canopy:open-tab:start",
	openToFirstScreen: "canopy:open-to-first-screen",
	graphLoadToFirstScreen: "canopy:graph-load-to-first-screen",
} as const;

let pendingOpenMarkPending = false;
let pendingOpenRepositoryId: string | null = null;

function getPerformanceApi(): Performance | null {
	if (typeof globalThis.performance === "undefined") {
		return null;
	}
	const perf = globalThis.performance;
	if (
		typeof perf.mark !== "function" ||
		typeof perf.measure !== "function" ||
		typeof perf.getEntriesByName !== "function"
	) {
		return null;
	}
	return perf;
}

function safeMark(perf: Performance, name: string): void {
	try {
		perf.mark(name);
	} catch {
		// Performance API marks must never fail graph rendering.
	}
}

function safeMeasure(
	perf: Performance,
	name: string,
	startMark: string,
	endMark: string,
): void {
	try {
		if (
			perf.getEntriesByName(startMark, "mark").length > 0 &&
			perf.getEntriesByName(endMark, "mark").length > 0
		) {
			perf.measure(name, startMark, endMark);
		}
	} catch {
		// Ignore missing marks when components mount outside an open action.
	}
}

function graphLoadStartMark(repositoryId: string): string {
	return `canopy:graph-load:start:${repositoryId}`;
}

function graphDataReceivedMark(repositoryId: string): string {
	return `canopy:graph-load:data:${repositoryId}`;
}

function graphFirstPaintMark(repositoryId: string): string {
	return `canopy:graph-first-paint:${repositoryId}`;
}

export function markOpenRepositoryStart(): void {
	pendingOpenMarkPending = true;
	pendingOpenRepositoryId = null;
	const perf = getPerformanceApi();
	if (perf === null) return;
	safeMark(perf, GRAPH_TIMING_MARKS.openTabStart);
}

export function pairOpenedRepository(repositoryId: string | null): void {
	if (!pendingOpenMarkPending || repositoryId === null) {
		pendingOpenMarkPending = false;
		pendingOpenRepositoryId = null;
		return;
	}
	pendingOpenMarkPending = false;
	pendingOpenRepositoryId = repositoryId;
}

export function clearPendingOpenTiming(): void {
	pendingOpenMarkPending = false;
	pendingOpenRepositoryId = null;
}

export function markGraphLoadStart(repositoryId: string): void {
	const perf = getPerformanceApi();
	if (perf === null) return;
	safeMark(perf, graphLoadStartMark(repositoryId));
}

export function markGraphDataReceived(repositoryId: string): void {
	const perf = getPerformanceApi();
	if (perf === null) return;
	safeMark(perf, graphDataReceivedMark(repositoryId));
}

export function markGraphFirstPaint(repositoryId: string): void {
	const perf = getPerformanceApi();
	if (perf === null) return;
	const endMark = graphFirstPaintMark(repositoryId);
	safeMark(perf, endMark);
	if (pendingOpenRepositoryId === repositoryId) {
		pendingOpenRepositoryId = null;
		safeMeasure(
			perf,
			GRAPH_TIMING_MARKS.openToFirstScreen,
			GRAPH_TIMING_MARKS.openTabStart,
			endMark,
		);
	}
	safeMeasure(
		perf,
		GRAPH_TIMING_MARKS.graphLoadToFirstScreen,
		graphLoadStartMark(repositoryId),
		endMark,
	);
}
