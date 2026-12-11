import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { CommitDetailPanel } from "../commit-detail";
import { renderCommandErrorNotice } from "../components";
import type { CommandError } from "../ipc/bindings";
import { WORKING_COPY_ROW_ID, WorkingCopyPanel } from "../working-copy";
import type { GraphData } from "./graph-data";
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
				status: data.workingCopy,
				selectedEntryKey: model.selectedWorkingCopyEntryKey,
				statusRevision: model.workingCopyRevision,
			},
			onEmit: {
				SelectedEntry: ({ entryKey }) =>
					GraphViewMessage.SelectedWorkingCopyEntry({ entryKey }),
				// Mutating commands already trigger reloadOnCompletedOperation via OperationStateKey.
				MutatedWorkingCopy: () => undefined,
				RequestedClose: () => GraphViewMessage.ClearedSelection(),
				DialogOpenChanged: ({ open }) =>
					GraphViewMessage.WorkingCopyDialogOpenChanged({ open }),
				Committed: () => GraphViewMessage.RequestedReload(),
				RequestedReload: () => GraphViewMessage.RequestedReload(),
			},
		});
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
			loadedCommitHashes: data.commitHashes,
		},
		onEmit: {
			SelectedParent: ({ hash }) =>
				GraphViewMessage.SelectedParentCommit({ hash }),
			RequestedClose: () => GraphViewMessage.ClearedSelection(),
		},
	});
}
