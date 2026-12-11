import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import type { CommandError, TabEntry, TabsSnapshot } from "../ipc/bindings";
import { PullStrategyChoiceSchema, PullStrategySchema } from "../sync";
import {
	OpenWorktreeResultSchema,
	WorktreeActivation,
	WorktreeNotice,
} from "../worktrees";
import {
	DivergentPullStateSchema,
	PendingSyncActionSchema,
	pruneSyncShellForTabs,
	SyncErrorEntrySchema,
} from "./sync-shell";
import { planTabNavUpdate, TabNavDirection } from "./tab-navigation";
import {
	CommandErrorSchema,
	ExecutablesInfoSchema,
	TabEntrySchema,
	TabsSnapshotSchema,
} from "./tabs-ipc";

export { planTabNavUpdate };

const StartupPhase = Schema.Literals(["loading", "ready", "missingGit"]);

const ShellErrorSchema = Schema.Struct({
	action: Schema.String,
	error: CommandErrorSchema,
});

export const RepositoryShellModel = Schema.Struct({
	phase: StartupPhase,
	tabs: Schema.Array(TabEntrySchema),
	activeTabId: Schema.NullOr(Schema.String),
	confirmedActiveTabId: Schema.NullOr(Schema.String),
	snapshotRevision: Schema.Finite,
	selectionRevision: Schema.Finite,
	pendingSelection: Schema.Boolean,
	shellError: Schema.NullOr(ShellErrorSchema),
	syncErrorsByRepository: Schema.Record(Schema.String, SyncErrorEntrySchema),
	divergentPullByRepository: Schema.Record(
		Schema.String,
		DivergentPullStateSchema,
	),
	pendingSyncByRepository: Schema.Record(
		Schema.String,
		PendingSyncActionSchema,
	),
	expandedAutoFetchErrorRepositoryId: Schema.NullOr(Schema.String),
	worktreeNotice: Schema.NullOr(WorktreeNotice),
	openingWorktreePath: Schema.NullOr(Schema.String),
	worktreeActivationRevision: Schema.Finite,
	openingFolder: Schema.Boolean,
	closingTabIds: Schema.Array(Schema.String),
	focusedTabId: Schema.NullOr(Schema.String),
	pendingFocusHandoff: Schema.Boolean,
});
export type RepositoryShellModel = typeof RepositoryShellModel.Type;

export const RepositoryShellMessage = UiSchema.TaggedEnum({
	SucceededLoadEnvironment: { executables: ExecutablesInfoSchema },
	FailedLoadEnvironment: { error: CommandErrorSchema },
	SucceededRestoreTabs: { snapshot: TabsSnapshotSchema },
	FailedRestoreTabs: { error: CommandErrorSchema },
	RequestedOpenRepository: {},
	CompletedPickFolder: { path: Schema.NullOr(Schema.String) },
	FailedPickFolder: { error: CommandErrorSchema },
	SucceededOpenTab: { snapshot: TabsSnapshotSchema },
	FailedOpenTab: { error: CommandErrorSchema },
	ClickedTab: { tabId: Schema.String },
	PressedTabNav: { direction: TabNavDirection },
	SucceededSetActiveTab: {
		snapshot: TabsSnapshotSchema,
		revision: Schema.Finite,
	},
	FailedSetActiveTab: {
		error: CommandErrorSchema,
		revision: Schema.Finite,
	},
	ClickedCloseTab: { tabId: Schema.String },
	RequestedCloseActiveTab: {},
	SucceededCloseTab: {
		snapshot: TabsSnapshotSchema,
		tabId: Schema.String,
	},
	FailedCloseTab: {
		error: CommandErrorSchema,
		tabId: Schema.String,
	},
	ClickedDismissError: {},
	ActivatedWorktree: {
		repositoryId: Schema.String,
		worktree: WorktreeActivation,
	},
	SucceededOpenWorktree: {
		result: OpenWorktreeResultSchema,
		worktreePath: Schema.String,
		activationRevision: Schema.Finite,
	},
	FailedOpenWorktree: {
		error: CommandErrorSchema,
		worktreePath: Schema.String,
		activationRevision: Schema.Finite,
	},
	ClickedDismissWorktreeNotice: {},
	ClickedFetch: { repositoryId: Schema.String },
	SucceededFetch: { repositoryId: Schema.String },
	FailedFetch: { repositoryId: Schema.String, error: CommandErrorSchema },
	ClickedPull: { repositoryId: Schema.String, strategy: PullStrategySchema },
	SelectedPullStrategy: {
		repositoryId: Schema.String,
		strategy: PullStrategyChoiceSchema,
		branchIdentity: Schema.String,
		upstreamIdentity: Schema.String,
	},
	ClosedPullStrategyDialog: { repositoryId: Schema.String },
	SucceededPull: { repositoryId: Schema.String },
	FailedPull: {
		repositoryId: Schema.String,
		strategy: PullStrategySchema,
		expectedBranchIdentity: Schema.NullOr(Schema.String),
		expectedUpstreamIdentity: Schema.NullOr(Schema.String),
		error: CommandErrorSchema,
	},
	ClickedDismissSyncError: { repositoryId: Schema.String },
	ToggledAutoFetchError: { repositoryId: Schema.String },
	ClickedDismissAutoFetchError: {},
	FocusedTabTrigger: { tabId: Schema.String },
	BlurredTabTrigger: { tabId: Schema.String },
	FocusedOpenRepository: {},
});
export type RepositoryShellMessage = typeof RepositoryShellMessage.Type;

export function createInitialShellModel(): RepositoryShellModel {
	return {
		phase: "loading",
		tabs: [],
		activeTabId: null,
		confirmedActiveTabId: null,
		snapshotRevision: 0,
		selectionRevision: 0,
		pendingSelection: false,
		shellError: null,
		syncErrorsByRepository: {},
		divergentPullByRepository: {},
		pendingSyncByRepository: {},
		expandedAutoFetchErrorRepositoryId: null,
		worktreeNotice: null,
		openingWorktreePath: null,
		worktreeActivationRevision: 0,
		openingFolder: false,
		closingTabIds: [],
		focusedTabId: null,
		pendingFocusHandoff: false,
	};
}

export function findActiveTab(
	tabs: ReadonlyArray<TabEntry>,
	activeTabId: string | null,
): TabEntry | null {
	if (tabs.length === 0) {
		return null;
	}
	if (activeTabId !== null) {
		const matched = tabs.find((tab) => tab.id === activeTabId);
		if (matched !== undefined) {
			return matched;
		}
	}
	return tabs[0] ?? null;
}

function reconciledActiveTabId(
	tabs: ReadonlyArray<TabEntry>,
	confirmedActiveTabId: string | null,
): string | null {
	return confirmedActiveTabId !== null &&
		tabs.some((tab) => tab.id === confirmedActiveTabId)
		? confirmedActiveTabId
		: (findActiveTab(tabs, null)?.id ?? null);
}

export function applySetActiveFailure(
	model: RepositoryShellModel,
	error: CommandError,
	revision: number,
): Partial<RepositoryShellModel> {
	if (revision !== model.selectionRevision) {
		return {};
	}
	return {
		activeTabId: reconciledActiveTabId(model.tabs, model.confirmedActiveTabId),
		pendingSelection: false,
		shellError: { action: "Switch tab", error },
	};
}

export function closeTabRequestArgs(
	model: RepositoryShellModel,
	tabId: string,
) {
	const hasPending = model.pendingSelection && model.activeTabId !== null;
	return {
		tabId,
		activeTabId: hasPending ? model.activeTabId : null,
		selectionRevision: hasPending ? model.selectionRevision : null,
	};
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
	const resolvedActiveTabId =
		patch.activeTabId === undefined ? model.activeTabId : patch.activeTabId;
	const lostFocusedTab =
		model.focusedTabId !== null &&
		!snapshot.tabs.some((tab) => tab.id === model.focusedTabId);
	const activeChangedWhilePending =
		model.pendingFocusHandoff && resolvedActiveTabId !== model.focusedTabId;
	if (!lostFocusedTab && !activeChangedWhilePending) {
		return { patch, focusTargetTabId: undefined };
	}
	// Preserve pending focus handoff target so consecutive closes or opens before
	// render retarget to the final active tab (or Open Repository when none remain).
	return {
		patch: {
			...patch,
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
	const preservePendingSelection =
		model.pendingSelection &&
		model.activeTabId !== null &&
		snapshot.tabs.some((tab) => tab.id === model.activeTabId);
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
		model.pendingSelection &&
		model.activeTabId !== null &&
		snapshot.tabs.some((tab) => tab.id === model.activeTabId);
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
	const preservePendingSelection =
		model.pendingSelection &&
		model.activeTabId !== null &&
		snapshot.tabs.some((tab) => tab.id === model.activeTabId);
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
