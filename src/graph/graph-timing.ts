const GRAPH_TIMING_MARKS = {
	openToFirstScreen: "canopy:open-to-first-screen",
	graphLoadToFirstScreen: "canopy:graph-load-to-first-screen",
} as const;

let openSequence = 0;
const pendingOpenMarksByRepository = new Map<string, string>();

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

export function markOpenRepositoryStart(): string {
	openSequence += 1;
	const startMark = `canopy:open-tab:start:${openSequence}`;
	const perf = getPerformanceApi();
	if (perf !== null) {
		safeMark(perf, startMark);
	}
	return startMark;
}

export function pairOpenedRepository(
	startMark: string,
	repositoryId: string | null,
): void {
	if (repositoryId === null) {
		return;
	}
	pendingOpenMarksByRepository.set(repositoryId, startMark);
}

export function clearPendingOpenTiming(startMark: string): void {
	for (const [repoId, mark] of pendingOpenMarksByRepository) {
		if (mark === startMark) {
			pendingOpenMarksByRepository.delete(repoId);
		}
	}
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
	const startMark = pendingOpenMarksByRepository.get(repositoryId);
	if (startMark !== undefined) {
		pendingOpenMarksByRepository.delete(repositoryId);
		safeMeasure(perf, GRAPH_TIMING_MARKS.openToFirstScreen, startMark, endMark);
	}
	safeMeasure(
		perf,
		GRAPH_TIMING_MARKS.graphLoadToFirstScreen,
		graphLoadStartMark(repositoryId),
		endMark,
	);
}
