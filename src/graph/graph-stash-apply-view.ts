import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { AbortStashApplyDialog } from "../history";
import { GraphViewMessage, type GraphViewModel } from "./graph-view-model";

export function isAbortStashApplyDialogOpen(model: GraphViewModel): boolean {
	const dialog = model.abortStashApplyDialog;
	return (
		dialog !== null &&
		model.data?.workingCopy.stashApply?.stashHash === dialog.stashHash
	);
}

export function renderAbortStashApplyDialog(
	h: Html.H<GraphViewMessage>,
	repositoryId: string,
	model: GraphViewModel,
) {
	const dialog = model.abortStashApplyDialog;
	// A dialog outlives its apply when the conflicts were resolved elsewhere.
	if (!isAbortStashApplyDialogOpen(model) || dialog === null) {
		return View.text("");
	}
	return AbortStashApplyDialog(h, {
		key: `abort-stash-apply-dialog-${model.operationDialogRevision}`,
		props: {
			repositoryId,
			stashHash: dialog.stashHash,
			stashMessage: dialog.stashMessage,
			pending: model.abortingStashApply,
		},
		onEmit: {
			Confirmed: ({ stashHash }) =>
				GraphViewMessage.ConfirmedAbortStashApply({ stashHash }),
			Closed: () => GraphViewMessage.ClosedAbortStashApplyDialog(),
		},
	});
}
