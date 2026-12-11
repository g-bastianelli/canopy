import { Schema } from "effect";
import { type Component, UiSchema } from "effect/ui";
import {
	BranchContextMenuFocusTarget,
	BranchContextMenuState,
	CheckoutBranchResultSchema,
	CheckoutTargetSchema,
	CreateBranchResultSchema,
	DeleteLocalBranchResultSchema,
	DeleteRemoteBranchResultSchema,
	RemoteBranchMenuEntry,
	StashAndSwitchResultSchema,
} from "../branches";
import type { OperationStateKey } from "../components";
import {
	CachedConflictDraftSchema,
	TextConflictDraftSchema,
} from "../conflicts";
import { OperationActionResultSchema } from "../history";
import { CommandErrorSchema } from "../ipc/command-error";
import type { PullRequestStateKey } from "../pull-requests";
import {
	ApplyStashResultSchema,
	CreateStashResultSchema,
	DropStashResultSchema,
	StashContextMenuFocusTargetSchema,
	StashContextMenuState,
	WorkingCopyStatusSchema,
} from "../working-copy";
import { WorktreeActivation } from "../worktrees";
import {
	BranchContextMenuOpener,
	BranchDialogState,
	BranchErrorSchema,
} from "./graph-branch-state";
import { GraphDataSchema } from "./graph-data";
import { GraphSnapshotSchema, HistoryPageSchema } from "./graph-ipc-schemas";
import {
	OperationDialogState,
	OperationErrorSchema,
	OperationNoticeSchema,
	PendingOperationActionSchema,
} from "./graph-operation-state";
import { RowNavDirection } from "./graph-selection";
import {
	DropStashDialogState,
	StashContextMenuOpener,
	StashErrorSchema,
} from "./graph-stash-state";

const GraphPhase = Schema.Literals(["loading", "ready", "error"]);

export const GraphViewEvents = UiSchema.TaggedEnum({
	WorktreeActivated: {
		repositoryId: Schema.String,
		worktree: WorktreeActivation,
	},
});
export type GraphViewEvents = typeof GraphViewEvents.Type;

export const GraphViewModel = Schema.Struct({
	phase: GraphPhase,
	data: Schema.NullOr(GraphDataSchema),
	snapshotError: Schema.NullOr(CommandErrorSchema),
	reloadError: Schema.NullOr(CommandErrorSchema),
	workingCopyError: Schema.NullOr(CommandErrorSchema),
	nextPageError: Schema.NullOr(CommandErrorSchema),
	blockedNextPageOffset: Schema.NullOr(Schema.Finite),
	loadingNextPage: Schema.Boolean,
	reloading: Schema.Boolean,
	pendingReload: Schema.Boolean,
	skippedSupersededReload: Schema.Boolean,
	loadedPageCount: Schema.Finite,
	selectedRowId: Schema.NullOr(Schema.String),
	selectedCommitHash: Schema.NullOr(Schema.String),
	selectedWorkingCopyEntryKey: Schema.NullOr(Schema.String),
	openOverflowRowId: Schema.NullOr(Schema.String),
	hoverOverflowRowId: Schema.NullOr(Schema.String),
	suppressedHoverOverflowRowId: Schema.NullOr(Schema.String),
	scrollTop: Schema.Finite,
	keyboardScrollRevision: Schema.Finite,
	viewportHeight: Schema.Finite,
	requestGeneration: Schema.Finite,
	nextPageGeneration: Schema.Finite,
	lastSeenCompletedOperationRevision: Schema.Finite,
	workingCopyRevision: Schema.Finite,
	contextMenu: Schema.NullOr(BranchContextMenuState),
	lastContextMenuOpener: Schema.NullOr(BranchContextMenuOpener),
	branchDialog: Schema.NullOr(BranchDialogState),
	branchDialogRevision: Schema.Finite,
	branchError: Schema.NullOr(BranchErrorSchema),
	pullRequestError: Schema.NullOr(CommandErrorSchema),
	workingCopyDialogOpen: Schema.Boolean,
	stashContextMenu: Schema.NullOr(StashContextMenuState),
	lastStashContextMenuOpener: Schema.NullOr(StashContextMenuOpener),
	dropStashDialog: Schema.NullOr(DropStashDialogState),
	dropStashDialogRevision: Schema.Finite,
	stashError: Schema.NullOr(StashErrorSchema),
	conflictViewOpen: Schema.Boolean,
	conflictStepRevision: Schema.Finite,
	conflictDraftsByKey: Schema.Record(Schema.String, CachedConflictDraftSchema),
	pendingOperationAction: Schema.NullOr(PendingOperationActionSchema),
	operationDialog: Schema.NullOr(OperationDialogState),
	operationDialogRevision: Schema.Finite,
	operationError: Schema.NullOr(OperationErrorSchema),
	operationNotice: Schema.NullOr(OperationNoticeSchema),
	openConflictViewOnReload: Schema.Boolean,
	autoOpenConflictArmed: Schema.Boolean,
	reloadingFromCompletedRevision: Schema.NullOr(Schema.Finite),
});
export type GraphViewModel = typeof GraphViewModel.Type;

export const GraphViewMessage = UiSchema.TaggedEnum({
	RequestedReload: {},
	ReceivedRepositoryChanged: { repositoryId: Schema.String },
	SucceededLoadSnapshot: {
		snapshot: GraphSnapshotSchema,
		workingCopy: WorkingCopyStatusSchema,
		workingCopyError: Schema.NullOr(CommandErrorSchema),
		generation: Schema.Finite,
	},
	FailedLoadSnapshot: {
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	SucceededReloadGraph: {
		snapshot: GraphSnapshotSchema,
		extraPages: Schema.Array(HistoryPageSchema),
		workingCopy: WorkingCopyStatusSchema,
		workingCopyError: Schema.NullOr(CommandErrorSchema),
		generation: Schema.Finite,
	},
	FailedReloadGraph: {
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	DismissedReloadError: {},
	DismissedWorkingCopyError: {},
	Scrolled: { top: Schema.Finite },
	ResizedViewport: { height: Schema.Finite },
	ClickedRow: { rowId: Schema.String },
	ClearedSelection: {},
	SelectedWorkingCopyEntry: { entryKey: Schema.String },
	SelectedParentCommit: { hash: Schema.String },
	ClickedWorktree: { worktree: WorktreeActivation },
	ToggledOverflow: { rowId: Schema.String },
	EnteredOverflow: { rowId: Schema.String },
	LeftOverflow: { rowId: Schema.String },
	ClosedOverflow: {},
	PressedRowNav: { direction: RowNavDirection },
	SucceededLoadNextPage: {
		page: HistoryPageSchema,
		generation: Schema.Finite,
	},
	FailedLoadNextPage: {
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	RetriedNextPage: {},
	DismissedNextPageError: {},
	OpenedCommitMenu: {
		commitHash: Schema.String,
		commitSubject: Schema.String,
		x: Schema.Finite,
		y: Schema.Finite,
	},
	OpenedBranchMenu: {
		branchName: Schema.String,
		isCurrentHead: Schema.Boolean,
		isLossyName: Schema.Boolean,
		remoteBranches: Schema.Array(RemoteBranchMenuEntry),
		commitHash: Schema.String,
		commitSubject: Schema.String,
		x: Schema.Finite,
		y: Schema.Finite,
	},
	OpenedRemoteBranchMenu: {
		remote: Schema.String,
		branch: Schema.String,
		displayName: Schema.String,
		hasLocalBranch: Schema.Boolean,
		isDefault: Schema.Boolean,
		isLossyName: Schema.Boolean,
		commitHash: Schema.String,
		commitSubject: Schema.String,
		x: Schema.Finite,
		y: Schema.Finite,
	},
	ClosedContextMenu: {},
	NavigatedContextMenu: { target: BranchContextMenuFocusTarget },
	RequestedCheckoutLocalBranch: {
		branchName: Schema.String,
		isLossyName: Schema.Boolean,
	},
	RequestedCheckoutRemoteBranch: {
		remote: Schema.String,
		branch: Schema.String,
		isLossyName: Schema.Boolean,
		hasLocalBranch: Schema.Boolean,
	},
	SucceededCheckoutBranch: {
		target: CheckoutTargetSchema,
		result: CheckoutBranchResultSchema,
	},
	FailedCheckoutBranch: {
		target: CheckoutTargetSchema,
		error: CommandErrorSchema,
	},
	ConfirmedStashAndSwitch: {
		target: CheckoutTargetSchema,
	},
	SucceededStashAndSwitch: {
		target: CheckoutTargetSchema,
		result: StashAndSwitchResultSchema,
	},
	FailedStashAndSwitch: {
		target: CheckoutTargetSchema,
		error: CommandErrorSchema,
	},
	RequestedCreateBranch: {
		commitHash: Schema.String,
		commitSubject: Schema.String,
	},
	RequestedDeleteBranch: {
		branchName: Schema.String,
		isLossyName: Schema.Boolean,
	},
	RequestedDeleteRemoteBranch: {
		remote: Schema.String,
		branch: Schema.String,
		isLossyName: Schema.Boolean,
	},
	ClosedBranchDialog: {},
	ConfirmedCreateBranch: {
		branchName: Schema.String,
		commitHash: Schema.String,
	},
	SucceededCreateBranch: {
		result: CreateBranchResultSchema,
		commitHash: Schema.String,
		commitSubject: Schema.String,
	},
	FailedCreateBranch: { error: CommandErrorSchema },
	ConfirmedDeleteBranch: {
		branchName: Schema.String,
		expectedTipHash: Schema.String,
		expectedUnreachableCommitCount: Schema.Finite,
	},
	SucceededDeleteBranch: { result: DeleteLocalBranchResultSchema },
	FailedDeleteBranch: { error: CommandErrorSchema },
	ConfirmedDeleteRemoteBranch: {
		remote: Schema.String,
		branch: Schema.String,
		expectedRemoteBranch: Schema.String,
		expectedTipHash: Schema.String,
		expectedUnreachableCommitCount: Schema.Finite,
	},
	SucceededDeleteRemoteBranch: { result: DeleteRemoteBranchResultSchema },
	FailedDeleteRemoteBranch: { error: CommandErrorSchema },
	RequestedOpenWorktreeFromDialog: { worktree: WorktreeActivation },
	DismissedBranchError: {},
	ClickedPullRequestBadge: { url: Schema.String },
	SucceededOpenPullRequest: {},
	FailedOpenPullRequest: { error: CommandErrorSchema },
	DismissedPullRequestError: {},
	WorkingCopyDialogOpenChanged: { open: Schema.Boolean },
	OpenedWorkingCopyMenu: {
		changedFileCount: Schema.Finite,
		x: Schema.Finite,
		y: Schema.Finite,
	},
	OpenedStashMenu: {
		stashRowId: Schema.String,
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.String,
		x: Schema.Finite,
		y: Schema.Finite,
	},
	ClosedStashContextMenu: {},
	NavigatedStashContextMenu: { target: StashContextMenuFocusTargetSchema },
	RequestedCreateStash: {},
	SucceededCreateStash: { result: CreateStashResultSchema },
	FailedCreateStash: { error: CommandErrorSchema },
	RequestedApplyStash: {
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.String,
	},
	RequestedPopStash: {
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.String,
	},
	SucceededApplyStash: {
		actionLabel: Schema.String,
		result: ApplyStashResultSchema,
	},
	FailedApplyStash: {
		actionLabel: Schema.String,
		error: CommandErrorSchema,
	},
	RequestedDropStash: {
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.String,
	},
	ClosedDropStashDialog: {},
	ConfirmedDropStash: {
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.String,
	},
	SucceededDropStash: { result: DropStashResultSchema },
	FailedDropStash: { error: CommandErrorSchema },
	DismissedStashError: {},
	OpenedConflictView: {},
	SelectedConflictFile: { entryKey: Schema.String },
	ClosedConflictView: {},
	UpdatedConflictDraft: {
		entryKey: Schema.String,
		version: Schema.String,
		draft: TextConflictDraftSchema,
	},
	ResolvedConflictFile: {
		path: Schema.String,
		remainingConflictCount: Schema.Finite,
	},
	RequestedContinueOperation: {},
	RequestedSkipOperation: {},
	RequestedAbortOperation: {},
	ClosedOperationDialog: {},
	ConfirmedOperationDialog: { dialog: OperationDialogState },
	SucceededOperationAction: { result: OperationActionResultSchema },
	FailedOperationAction: {
		actionLabel: Schema.String,
		error: CommandErrorSchema,
	},
	DismissedOperationError: {},
	DismissedOperationNotice: {},
	ChangedOperationState: {},
});
export type GraphViewMessage = typeof GraphViewMessage.Type;

export type GraphViewUpdateCtx = Component.Update<
	GraphViewModel,
	GraphViewMessage,
	GraphViewEvents,
	{ readonly repositoryId: string; readonly repositoryName: string },
	{},
	GraphViewMessage,
	{
		readonly operations: {
			readonly owner: typeof OperationStateKey;
			readonly onChange: () => GraphViewMessage;
		};
		readonly pullRequests: typeof PullRequestStateKey;
	}
>;

export function worktreeActivatedEvent(
	repositoryId: string,
	worktree: WorktreeActivation,
) {
	return GraphViewEvents.WorktreeActivated({ repositoryId, worktree });
}
