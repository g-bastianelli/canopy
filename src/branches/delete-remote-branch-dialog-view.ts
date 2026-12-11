import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { renderCommandErrorNotice } from "../components";
import type {
	CommandError,
	PullRequestSummary,
	RemoteBranchDeletePlan,
} from "../ipc/bindings";
import type { DeleteRemoteBranchDialogMessage } from "./delete-remote-branch-dialog-state";

function assertNeverPlan(value: never): never {
	throw new Error(`Unexpected remote delete plan: ${JSON.stringify(value)}`);
}

function formatUnreachableWarning(count: number): string {
	const unit = count === 1 ? "commit" : "commits";
	return `${count} ${unit} will no longer be reachable from any other branch, tag, or remote-tracking ref.`;
}

function renderPlanContent(
	h: Html.H<DeleteRemoteBranchDialogMessage>,
	plan: RemoteBranchDeletePlan,
	openOrDraftPr: PullRequestSummary | null,
	busy: boolean,
	confirmationChanged: boolean,
	onConfirm: DeleteRemoteBranchDialogMessage,
	onCancel: DeleteRemoteBranchDialogMessage,
) {
	switch (plan.kind) {
		case "confirm": {
			const hasLoss = plan.unreachableCommitCount > 0;
			const targetDisplay = `${plan.remote}/${plan.remoteBranch}`;
			const trackingDisplay = `${plan.remote}/${plan.branch}`;
			const isMappedAlias = plan.remoteBranch !== plan.branch;
			const impactCopy = isMappedAlias
				? `This deletes branch ${plan.remoteBranch} on remote ${plan.remote} (tracked locally as ${trackingDisplay}) for everyone. Local branches are not changed.`
				: `This deletes branch ${plan.remoteBranch} on remote ${plan.remote} for everyone. Local branches are not changed.`;
			return {
				title: `Delete ${targetDisplay}?`,
				body: [
					confirmationChanged
						? h.div
								.class("branch-dialog-warning")
								.attrs({ role: "alert" })
								.children(
									h.strong.children("Remote branch state changed"),
									h.p.children(
										"The remote branch target, tip, or reachable commits changed while this dialog was open. Review the updated impact before deleting.",
									),
								)
						: View.text(""),
					h.p.class("branch-dialog-copy").children(impactCopy),
					hasLoss
						? h.div
								.class("branch-dialog-warning")
								.attrs({ role: "alert" })
								.children(
									h.strong.children("Unreachable commits"),
									h.p.children(
										formatUnreachableWarning(plan.unreachableCommitCount),
									),
								)
						: h.p
								.class("branch-dialog-copy-muted")
								.children(
									`0 commits are unique to ${trackingDisplay}; all of its commits are reachable from another branch, tag, or remote-tracking ref.`,
								),
					openOrDraftPr !== null
						? h.div
								.class("branch-dialog-warning")
								.attrs({ role: "alert", "data-pr-close-warning": "true" })
								.children(
									h.strong.children(
										`Pull request #${openOrDraftPr.number} will be closed`,
									),
									h.p.children(
										`Deleting ${targetDisplay} will close the ${openOrDraftPr.state} pull request #${openOrDraftPr.number}.`,
									),
								)
						: View.text(""),
				],
				actions: [
					h.button
						.attr("type", "button")
						.class("shell-button", "shell-button-ghost")
						.on("click", onCancel)
						.children("Cancel"),
					h.button
						.attr("type", "button")
						.class(
							"shell-button",
							"shell-button-danger",
							"shell-button-danger-solid",
						)
						.disabled(busy)
						.on("click", onConfirm)
						.children(`Delete ${targetDisplay}`),
				],
			};
		}
		case "refusedDefaultBranch": {
			const displayName = `${plan.remote}/${plan.branch}`;
			return {
				title: `Cannot delete ${displayName}`,
				body: [
					h.p
						.class("branch-dialog-copy")
						.children(
							`${displayName} is the default branch of ${plan.remote} and cannot be deleted from Canopy.`,
						),
				],
				actions: [
					h.button
						.attr("type", "button")
						.class("shell-button", "shell-button-secondary")
						.on("click", onCancel)
						.children("Close"),
				],
			};
		}
		default: {
			return assertNeverPlan(plan);
		}
	}
}

export function renderDeleteRemoteBranchDialogView(
	h: Html.H<DeleteRemoteBranchDialogMessage>,
	props: {
		readonly remote: string;
		readonly branch: string;
		readonly phase: "loading" | "ready" | "error";
		readonly plan: RemoteBranchDeletePlan | null;
		readonly openOrDraftPr: PullRequestSummary | null;
		readonly error: CommandError | null;
		readonly busy: boolean;
		readonly confirmationChanged: boolean;
	},
	handlers: {
		readonly onConfirm: DeleteRemoteBranchDialogMessage;
		readonly onCancel: DeleteRemoteBranchDialogMessage;
	},
) {
	const displayName = `${props.remote}/${props.branch}`;
	let title = `Delete ${displayName}`;
	let body: ReadonlyArray<View.Content<DeleteRemoteBranchDialogMessage>> = [];
	let actions: ReadonlyArray<View.Content<DeleteRemoteBranchDialogMessage>> =
		[];

	if (props.phase === "loading") {
		body = [
			h.p
				.class("branch-dialog-copy")
				.attrs({ role: "status", "aria-live": "polite" })
				.children(`Checking ${displayName}\u2026`),
		];
		actions = [
			h.button
				.attr("type", "button")
				.class("shell-button", "shell-button-ghost")
				.on("click", handlers.onCancel)
				.children("Cancel"),
		];
	} else if (props.phase === "error" && props.error !== null) {
		title = `Could not inspect ${displayName}`;
		body = [
			renderCommandErrorNotice(h, {
				action: `Inspect remote branch ${displayName}`,
				error: props.error,
			}),
		];
		actions = [
			h.button
				.attr("type", "button")
				.class("shell-button", "shell-button-secondary")
				.on("click", handlers.onCancel)
				.children("Close"),
		];
	} else if (props.plan !== null) {
		const rendered = renderPlanContent(
			h,
			props.plan,
			props.openOrDraftPr,
			props.busy,
			props.confirmationChanged,
			handlers.onConfirm,
			handlers.onCancel,
		);
		title = rendered.title;
		body = rendered.body;
		actions = rendered.actions;
	}

	return h.dialog
		.modal(true)
		.class("branch-dialog")
		.attrs({
			"aria-labelledby": "delete-remote-branch-dialog-title",
			"data-dialog": "delete-remote-branch",
		})
		.on("cancel", handlers.onCancel)
		.children(
			h.div
				.class("branch-dialog-form")
				.children(
					h.div
						.class("branch-dialog-header")
						.children(
							h.h2
								.attrs({ id: "delete-remote-branch-dialog-title" })
								.class("branch-dialog-title")
								.children(title),
						),
					...body,
					h.div.class("branch-dialog-actions").children(...actions),
				),
		);
}
