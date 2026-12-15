import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { CommitDetailPanel } from "../commit-detail";
import { type OperationGate, renderCommandErrorNotice } from "../components";
import { ConflictView } from "../conflicts";
import {
	isActiveRepositoryOperation,
	type OperationBannerPendingAction,
	renderRepositoryOperationBanner,
	renderStashApplyBanner,
} from "../history";
import type {
	CommandError,
	WorkingCopyEntry,
	WorkingCopyStatus,
} from "../ipc/bindings";
import type { OperationError, OperationNotice } from "./graph-operation-state";
import {
	StashDetailPanel,
	WORKING_COPY_ROW_ID,
	WorkingCopyPanel,
} from "../working-copy";
import { resolveActiveConflictEntryKey } from "./graph-conflict-state";
import { type GraphData, stashNodeId } from "./graph-data";
import { resolveSelectedCommitHash } from "./graph-selection";
import { GraphViewMessage, type GraphViewModel } from "./graph-view-model";

export function renderWorkingCopyErrorBanner(
	h: Html.H<GraphViewMessage>,
	workingCopyError: CommandError | null,
) {
	if (workingCopyError === null) {
		return View.text("");
	}
	return renderCommandErrorNotice(h, {
		action: "Load working copy",
		error: workingCopyError,
		onDismiss: GraphViewMessage.DismissedWorkingCopyError(),
		retry: {
			label: "Retry",
			onRetry: GraphViewMessage.RequestedReload(),
		},
	});
}

export function renderOperationErrorBanner(
	h: Html.H<GraphViewMessage>,
	operationError: OperationError | null,
) {
	if (operationError === null) {
		return View.text("");
	}
	return renderCommandErrorNotice(h, {
		action: operationError.action,
		error: operationError.error,
		onDismiss: GraphViewMessage.DismissedOperationError(),
	});
}

export function renderOperationNoticeBanner(
	h: Html.H<GraphViewMessage>,
	operationNotice: OperationNotice | null,
) {
	if (operationNotice === null) {
		return View.text("");
	}
	return h.div
		.class("operation-banner")
		.attrs({ role: "status", "aria-live": "polite" })
		.children(
			h.div
				.class("operation-banner-body")
				.children(
					h.div
						.class("operation-banner-copy")
						.children(
							h.strong
								.class("operation-banner-title")
								.children(operationNotice.action),
							h.span
								.class("operation-banner-detail")
								.children(operationNotice.message),
						),
				),
			h.div
				.class("operation-banner-actions")
				.children(
					h.button
						.attr("type", "button")
						.class("shell-button", "shell-button-ghost")
						.on("click", GraphViewMessage.DismissedOperationNotice())
						.children("Dismiss"),
				),
		);
}

export function renderActiveOperationOrConflictsBanner(
	h: Html.H<GraphViewMessage>,
	workingCopy: WorkingCopyStatus,
	conflictedCount: number,
	gate: OperationGate,
	pendingOperationAction: OperationBannerPendingAction | null,
	showResolveConflicts: boolean,
	abortingStashApply: boolean,
) {
	if (isActiveRepositoryOperation(workingCopy.operation)) {
		return renderRepositoryOperationBanner(h, {
			operation: workingCopy.operation,
			conflictedCount,
			canSkipOperation: workingCopy.canSkipOperation,
			gate,
			pendingAction: pendingOperationAction,
			showResolveConflicts,
			onResolveConflicts: GraphViewMessage.OpenedConflictView(),
			onContinue: GraphViewMessage.RequestedContinueOperation(),
			onSkip: GraphViewMessage.RequestedSkipOperation(),
			onAbort: GraphViewMessage.RequestedAbortOperation(),
		});
	}
	if (workingCopy.stashApply !== undefined && conflictedCount > 0) {
		return renderStashApplyBanner(h, {
			stashMessage: workingCopy.stashApply.stashMessage,
			conflictedCount,
			gate,
			aborting: abortingStashApply,
			showResolveConflicts,
			onResolveConflicts: GraphViewMessage.OpenedConflictView(),
			onAbort: GraphViewMessage.RequestedAbortStashApply(),
		});
	}
	return showResolveConflicts
		? renderConflictsNoticeBar(h, conflictedCount)
		: View.text("");
}

function renderConflictsNoticeBar(
	h: Html.H<GraphViewMessage>,
	conflictedCount: number,
) {
	if (conflictedCount <= 0) {
		return View.text("");
	}
	const summary =
		conflictedCount === 1
			? "1 conflicted file needs resolution."
			: `${conflictedCount} conflicted files need resolution.`;
	return h.div
		.class("conflicts-notice-bar")
		.attrs({ role: "region", "aria-label": "Conflicts" })
		.children(
			h.span.class("conflicts-notice-summary").children(summary),
			h.button
				.attr("type", "button")
				.class("shell-button", "shell-button-primary")
				.on("click", GraphViewMessage.OpenedConflictView())
				.children("Resolve conflicts"),
		);
}

export function renderGraphConflictWorkspace(
	h: Html.H<GraphViewMessage>,
	repositoryId: string,
	model: GraphViewModel,
	conflictedEntries: ReadonlyArray<WorkingCopyEntry>,
) {
	const activeEntryKey = resolveActiveConflictEntryKey(
		conflictedEntries,
		model.selectedWorkingCopyEntryKey,
	);
	const stepPrefix =
		model.conflictStepRevision > 0 ? `step-${model.conflictStepRevision}:` : "";
	const workingCopy = model.data?.workingCopy;
	const stashApply =
		workingCopy !== undefined && workingCopy.operation === "none"
			? workingCopy.stashApply
			: undefined;
	return h.div.class("graph-workbench").children(
		ConflictView(h, {
			key: `${repositoryId}:conflict:${stepPrefix}${activeEntryKey ?? "none"}`,
			props: {
				repositoryId,
				conflictedEntries,
				selectedEntryKey: activeEntryKey,
				// D18: during a stash apply, incoming is the stash, named by its message.
				overrideIncomingLabel:
					stashApply !== undefined
						? `Incoming (${stashApply.stashMessage})`
						: null,
				savedDraft:
					activeEntryKey !== null
						? (model.conflictDraftsByKey[activeEntryKey] ?? null)
						: null,
			},
			onEmit: {
				SelectedFile: ({ entryKey }) =>
					GraphViewMessage.SelectedConflictFile({ entryKey }),
				RequestedClose: () => GraphViewMessage.ClosedConflictView(),
				DraftChanged: ({ entryKey, version, draft }) =>
					GraphViewMessage.UpdatedConflictDraft({ entryKey, version, draft }),
				ResolvedFile: ({ path, remainingConflictCount }) =>
					GraphViewMessage.ResolvedConflictFile({
						path,
						remainingConflictCount,
					}),
			},
		}),
	);
}

export function renderGraphDetailPane(
	h: Html.H<GraphViewMessage>,
	repositoryId: string,
	model: GraphViewModel,
	data: GraphData,
) {
	const isWorkingCopySelected =
		model.selectedRowId === WORKING_COPY_ROW_ID &&
		data.rows.some((row) => row.id === WORKING_COPY_ROW_ID);
	if (isWorkingCopySelected) {
		const headCommitHash =
			data.head.kind === "unborn" ? null : data.head.commit;
		return WorkingCopyPanel(h, {
			key: `${repositoryId}:working-copy`,
			props: {
				repositoryId,
				headCommitHash,
				reviewOpen: model.reviewOpen,
				status: data.workingCopy,
				selectedEntryKey: model.selectedWorkingCopyEntryKey,
				statusRevision: model.workingCopyRevision,
			},
			onEmit: {
				SelectedEntry: ({ entryKey }) =>
					GraphViewMessage.SelectedWorkingCopyEntry({ entryKey }),
				// Mutating commands already trigger reloadOnCompletedOperation via OperationStateKey.
				MutatedWorkingCopy: () => undefined,
				RequestedCloseReview: () => GraphViewMessage.ClosedReview(),
				RequestedStash: () => GraphViewMessage.RequestedCreateStash(),
				RequestedClose: () => GraphViewMessage.ClearedSelection(),
				DialogOpenChanged: ({ open }) =>
					GraphViewMessage.WorkingCopyDialogOpenChanged({ open }),
				Committed: () => GraphViewMessage.RequestedReload(),
				RequestedReload: () => GraphViewMessage.RequestedReload(),
			},
		});
	}

	if (model.selectedRowId?.startsWith("stash:") === true) {
		const selectedStashNodeId = model.selectedRowId.slice("stash:".length);
		const stash = data.stashes.find(
			(candidate) => stashNodeId(candidate) === selectedStashNodeId,
		);
		if (stash !== undefined) {
			return StashDetailPanel(h, {
				key: `${repositoryId}:stash:${stashNodeId(stash)}`,
				props: {
					repositoryId,
					stash,
					hasBaseCommit: data.commitHashes.has(stash.baseCommit),
				},
				onEmit: {
					RequestedApply: ({ stashHash, stashSelector, stashMessage }) =>
						GraphViewMessage.RequestedApplyStash({
							stashHash,
							stashSelector,
							stashMessage,
						}),
					RequestedPop: ({ stashHash, stashSelector, stashMessage }) =>
						GraphViewMessage.RequestedPopStash({
							stashHash,
							stashSelector,
							stashMessage,
						}),
					RequestedDrop: ({ stashHash, stashSelector, stashMessage }) =>
						GraphViewMessage.RequestedDropStash({
							stashHash,
							stashSelector,
							stashMessage,
						}),
					SelectedBaseCommit: ({ hash }) =>
						GraphViewMessage.SelectedParentCommit({ hash }),
					RequestedClose: () => GraphViewMessage.ClearedSelection(),
				},
			});
		}
	}

	const selectedCommitHash = resolveSelectedCommitHash(model);
	if (selectedCommitHash === null) {
		return View.text("");
	}

	return CommitDetailPanel(h, {
		key: `${repositoryId}:${selectedCommitHash}`,
		props: {
			repositoryId,
			commitHash: selectedCommitHash,
			reviewOpen: model.reviewOpen,
			loadedCommitHashes: data.commitHashes,
		},
		onEmit: {
			RequestedReview: () => GraphViewMessage.OpenedReview(),
			RequestedCloseReview: () => GraphViewMessage.ClosedReview(),
			SelectedParent: ({ hash }) =>
				GraphViewMessage.SelectedParentCommit({ hash }),
			RequestedClose: () => GraphViewMessage.ClearedSelection(),
		},
	});
}
