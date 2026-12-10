import { Schema } from "effect";
import type { TabEntry } from "../ipc/bindings";

export const TabNavDirection = Schema.Literals([
	"prev",
	"next",
	"first",
	"last",
]);
export type TabNavDirection = typeof TabNavDirection.Type;

function selectNavTarget(
	tabs: ReadonlyArray<TabEntry>,
	activeTabId: string | null,
	direction: TabNavDirection,
): TabEntry | null {
	if (tabs.length === 0) {
		return null;
	}
	const currentIndex =
		activeTabId === null
			? 0
			: Math.max(
					0,
					tabs.findIndex((tab) => tab.id === activeTabId),
				);
	switch (direction) {
		case "prev":
			return tabs[(currentIndex - 1 + tabs.length) % tabs.length] ?? null;
		case "next":
			return tabs[(currentIndex + 1) % tabs.length] ?? null;
		case "first":
			return tabs[0] ?? null;
		case "last":
			return tabs.at(-1) ?? null;
		default:
			return null;
	}
}

export function planTabNavUpdate(
	state: {
		readonly tabs: ReadonlyArray<TabEntry>;
		readonly activeTabId: string | null;
		readonly focusedTabId: string | null;
		readonly selectionRevision: number;
	},
	direction: TabNavDirection,
) {
	const target = selectNavTarget(
		state.tabs,
		state.focusedTabId ?? state.activeTabId,
		direction,
	);
	if (target === null) {
		return null;
	}
	const alreadyFocused = target.id === state.focusedTabId;
	if (alreadyFocused && target.id === state.activeTabId) {
		return null;
	}
	const focusPatch = alreadyFocused
		? {}
		: { focusedTabId: target.id, pendingFocusHandoff: true };
	const focusTabId = alreadyFocused ? null : target.id;
	if (target.id === state.activeTabId) {
		return { patch: focusPatch, setActive: null, focusTabId };
	}
	const revision = state.selectionRevision + 1;
	const patch = {
		...focusPatch,
		activeTabId: target.id,
		selectionRevision: revision,
		pendingSelection: true,
	};
	return { patch, setActive: { tabId: target.id, revision }, focusTabId };
}
