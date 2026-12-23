import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import {
	PullExplicitTargetSchema,
	PullStrategyChoiceSchema,
	PullStrategySchema,
	PushModeSchema,
} from "../sync";
import {
	OpenWorktreeResultSchema,
	WorktreeActivation,
	WorktreeDestinationSchema,
	WorktreeNotice,
} from "../worktrees";
import {
	PushRejectedStateSchema,
	PushRemotePickerStateSchema,
} from "./push-shell";
import {
	DivergentPullStateSchema,
	PendingSyncActionSchema,
	SyncErrorEntrySchema,
} from "./sync-shell";
import {
	applySetActiveFailure,
	closeTabRequestArgs,
	findActiveTab,
	planTabNavUpdate,
	TabNavDirection,
} from "./tab-navigation";
import {
	CommandErrorSchema,
	ExecutablesInfoSchema,
	TabEntrySchema,
	TabsSnapshotSchema,
} from "./tabs-ipc";

export {
	applySetActiveFailure,
	closeTabRequestArgs,
	findActiveTab,
	planTabNavUpdate,
};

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
	pushRemotePickerByRepository: Schema.Record(
		Schema.String,
		PushRemotePickerStateSchema,
	),
	pushRejectedByRepository: Schema.Record(
		Schema.String,
		PushRejectedStateSchema,
	),
	pendingSyncByRepository: Schema.Record(
		Schema.String,
		PendingSyncActionSchema,
	),
	expandedAutoFetchErrorRepositoryId: Schema.NullOr(Schema.String),
	dismissedPrNoticeRevisionByRepository: Schema.Record(
		Schema.String,
		Schema.Finite,
	),
	worktreeNotice: Schema.NullOr(WorktreeNotice),
	openingWorktreeByRepository: Schema.Record(
		Schema.String,
		Schema.Struct({
			destination: WorktreeDestinationSchema,
			path: Schema.String,
			activationRevision: Schema.Finite,
		}),
	),
	worktreeActivationRevision: Schema.Finite,
	paradevAvailable: Schema.Boolean,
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
		activationRevision: Schema.Finite,
	},
	FailedOpenWorktree: {
		error: CommandErrorSchema,
		destination: WorktreeDestinationSchema,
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
		explicitTarget: Schema.NullOr(PullExplicitTargetSchema),
	},
	RetriedPull: {
		repositoryId: Schema.String,
		strategy: PullStrategySchema,
		expectedBranchIdentity: Schema.NullOr(Schema.String),
		expectedUpstreamIdentity: Schema.NullOr(Schema.String),
		explicitTarget: Schema.NullOr(PullExplicitTargetSchema),
	},
	ClosedPullStrategyDialog: { repositoryId: Schema.String },
	SucceededPull: { repositoryId: Schema.String },
	FailedPull: {
		repositoryId: Schema.String,
		strategy: PullStrategySchema,
		expectedBranchIdentity: Schema.NullOr(Schema.String),
		expectedUpstreamIdentity: Schema.NullOr(Schema.String),
		explicitTarget: Schema.NullOr(PullExplicitTargetSchema),
		error: CommandErrorSchema,
	},
	ClickedPush: { repositoryId: Schema.String },
	RetriedPush: {
		repositoryId: Schema.String,
		mode: PushModeSchema,
	},
	ConfirmedPushRemote: {
		repositoryId: Schema.String,
		remoteIdentity: Schema.String,
		branchIdentity: Schema.String,
	},
	ClosedPushRemoteDialog: { repositoryId: Schema.String },
	RequestedPullAfterPushRejected: {
		repositoryId: Schema.String,
		branchIdentity: Schema.String,
		upstreamIdentity: Schema.NullOr(Schema.String),
		remoteIdentity: Schema.String,
		dstRefIdentity: Schema.String,
		setUpstream: Schema.Boolean,
	},
	ConfirmedForcePushWithLease: {
		repositoryId: Schema.String,
		branchIdentity: Schema.String,
		expectedLocalOid: Schema.String,
		remoteIdentity: Schema.String,
		expectedPushEndpointIdentity: Schema.String,
		dstRefIdentity: Schema.String,
		expectedRemoteOid: Schema.String,
		setUpstream: Schema.Boolean,
	},
	ClosedPushRejectedDialog: { repositoryId: Schema.String },
	SucceededPush: { repositoryId: Schema.String },
	FailedPush: {
		repositoryId: Schema.String,
		mode: PushModeSchema,
		error: CommandErrorSchema,
	},
	ClickedDismissSyncError: { repositoryId: Schema.String },
	ToggledAutoFetchError: { repositoryId: Schema.String },
	ClickedDismissAutoFetchError: {},
	ClickedDismissPullRequestNotice: {
		repositoryId: Schema.String,
		revision: Schema.Finite,
	},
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
		pushRemotePickerByRepository: {},
		pushRejectedByRepository: {},
		pendingSyncByRepository: {},
		expandedAutoFetchErrorRepositoryId: null,
		dismissedPrNoticeRevisionByRepository: {},
		worktreeNotice: null,
		openingWorktreeByRepository: {},
		worktreeActivationRevision: 0,
		paradevAvailable: false,
		openingFolder: false,
		closingTabIds: [],
		focusedTabId: null,
		pendingFocusHandoff: false,
	};
}
