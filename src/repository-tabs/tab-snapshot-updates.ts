import type { TabsSnapshot } from "../ipc/bindings";
import { pruneDismissedPrNoticeRevisions } from "../pull-requests";
import type { RepositoryShellModel } from "./repository-shell-model";
import { pruneSyncShellForTabs } from "./sync-shell";
import { reconciledActiveTabId } from "./tab-navigation";

function hasPendingActiveTab(
	model: RepositoryShellModel,
	snapshot: TabsSnapshot,
): boolean {
	return (
		model.pendingSelection &&
		model.activeTabId !== null &&
		snapshot.tabs.some((tab) => tab.id === model.activeTabId)
	);
}

function reconcileSnapshotUpdate(
	model: RepositoryShellModel,
	snapshot: TabsSnapshot,
	patch: Partial<RepositoryShellModel>,
): {
	readonly patch: Partial<RepositoryShellModel>;
	readonly focusTargetTabId: string | null | undefined;
} {
	if (snapshot.revision <= model.snapshotRevision) {
		return { patch, focusTargetTabId: undefined };
	}
	const openRepositoryIds = new Set(
		snapshot.tabs.flatMap((tab) =>
			tab.status === "open" ? [tab.repository.id] : [],
		),
	);
	const prunedPrNotices = pruneDismissedPrNoticeRevisions(
		model.dismissedPrNoticeRevisionByRepository,
		openRepositoryIds,
	);
	const basePatch: Partial<RepositoryShellModel> = {
		...patch,
		dismissedPrNoticeRevisionByRepository: prunedPrNotices,
	};
	const resolvedActiveTabId =
		basePatch.activeTabId === undefined
			? model.activeTabId
			: basePatch.activeTabId;
	const lostFocusedTab =
		model.focusedTabId !== null &&
		!snapshot.tabs.some((tab) => tab.id === model.focusedTabId);
	const activeChangedWhilePending =
		model.pendingFocusHandoff && resolvedActiveTabId !== model.focusedTabId;
	if (!lostFocusedTab && !activeChangedWhilePending) {
		return { patch: basePatch, focusTargetTabId: undefined };
	}
	// Preserve pending focus handoff target so consecutive closes or opens before
	// render retarget to the final active tab (or Open Repository when none remain).
	return {
		patch: {
			...basePatch,
			focusedTabId: resolvedActiveTabId,
			pendingFocusHandoff: true,
		},
		focusTargetTabId: resolvedActiveTabId,
	};
}

export function applyRestoreTabsUpdate(
	model: RepositoryShellModel,
	snapshot: TabsSnapshot,
) {
	const patch: Partial<RepositoryShellModel> =
		snapshot.revision <= model.snapshotRevision
			? { phase: "ready" }
			: {
					phase: "ready",
					tabs: snapshot.tabs,
					activeTabId: snapshot.activeTabId,
					confirmedActiveTabId: snapshot.activeTabId,
					snapshotRevision: snapshot.revision,
					selectionRevision: model.selectionRevision + 1,
					pendingSelection: false,
					shellError: null,
				};
	return reconcileSnapshotUpdate(model, snapshot, patch);
}

export function applyOpenTabUpdate(
	model: RepositoryShellModel,
	snapshot: TabsSnapshot,
) {
	if (snapshot.revision <= model.snapshotRevision) {
		return { patch: {}, focusTargetTabId: undefined };
	}
	const preservePendingSelection = hasPendingActiveTab(model, snapshot);
	return reconcileSnapshotUpdate(model, snapshot, {
		tabs: snapshot.tabs,
		snapshotRevision: snapshot.revision,
		confirmedActiveTabId: snapshot.activeTabId,
		activeTabId: preservePendingSelection
			? model.activeTabId
			: snapshot.activeTabId,
		pendingSelection: preservePendingSelection,
		...(model.shellError?.action === "Open repository"
			? { shellError: null }
			: {}),
	});
}

export function applySetActiveUpdate(
	model: RepositoryShellModel,
	snapshot: TabsSnapshot,
	revision: number,
) {
	const clearSwitchError =
		revision === model.selectionRevision &&
		model.shellError?.action === "Switch tab";
	if (snapshot.revision <= model.snapshotRevision) {
		if (revision !== model.selectionRevision) {
			return { patch: {}, focusTargetTabId: undefined };
		}
		return {
			patch: {
				activeTabId: reconciledActiveTabId(
					model.tabs,
					model.confirmedActiveTabId,
				),
				pendingSelection: false,
				...(clearSwitchError ? { shellError: null } : {}),
			},
			focusTargetTabId: undefined,
		};
	}
	const preservePendingSelection =
		revision !== model.selectionRevision &&
		hasPendingActiveTab(model, snapshot);
	const patch: Partial<RepositoryShellModel> = preservePendingSelection
		? {
				tabs: snapshot.tabs,
				confirmedActiveTabId: snapshot.activeTabId,
				snapshotRevision: snapshot.revision,
			}
		: {
				tabs: snapshot.tabs,
				activeTabId: snapshot.activeTabId,
				confirmedActiveTabId: snapshot.activeTabId,
				snapshotRevision: snapshot.revision,
				pendingSelection: false,
				...(clearSwitchError ? { shellError: null } : {}),
			};
	return reconcileSnapshotUpdate(model, snapshot, patch);
}

export function applyCloseTabUpdate(
	model: RepositoryShellModel,
	snapshot: TabsSnapshot,
	tabId: string,
) {
	const remainingClosing = model.closingTabIds.filter((id) => id !== tabId);
	if (snapshot.revision <= model.snapshotRevision) {
		return {
			patch: { closingTabIds: remainingClosing },
			focusTargetTabId: undefined,
		};
	}
	const preservePendingSelection = hasPendingActiveTab(model, snapshot);
	return reconcileSnapshotUpdate(model, snapshot, {
		tabs: snapshot.tabs,
		snapshotRevision: snapshot.revision,
		confirmedActiveTabId: snapshot.activeTabId,
		activeTabId: preservePendingSelection
			? model.activeTabId
			: snapshot.activeTabId,
		pendingSelection: preservePendingSelection,
		closingTabIds: remainingClosing,
		...pruneSyncShellForTabs(model, snapshot.tabs),
	});
}
