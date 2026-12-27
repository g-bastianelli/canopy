import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { renderCommandErrorNotice } from "../components";
import type { CommandError, LocalBranchDeletePlan } from "../ipc/bindings";
import type { DeleteBranchDialogMessage } from "./delete-branch-dialog-state";

function assertNeverPlan(value: never): never {
	throw new Error(`Unexpected delete plan: ${JSON.stringify(value)}`);
}

function formatUnreachableWarning(count: number): string {
	const unit = count === 1 ? "commit" : "commits";
	return `${count} ${unit} will no longer be reachable from any branch, tag, or remote-tracking ref.`;
}

function renderPlanContent(
	h: Html.H<DeleteBranchDialogMessage>,
	plan: LocalBranchDeletePlan,
	busy: boolean,
	confirmationChanged: boolean,
	onConfirm: DeleteBranchDialogMessage,
	onOpenInParadev: DeleteBranchDialogMessage,
	onDeleteWorktree: DeleteBranchDialogMessage,
	onCancel: DeleteBranchDialogMessage,
) {
	switch (plan.kind) {
		case "confirm": {
			const hasLoss = plan.unreachableCommitCount > 0;
			return {
				title: `Delete ${plan.branch}?`,
				body: [
					confirmationChanged
						? h.div
								.class("branch-dialog-warning")
								.attrs({ role: "alert" })
								.children(
									h.strong.children("Branch state changed"),
									h.p.children(
										"The branch tip or its reachable commits changed while this dialog was open. Review the updated impact before deleting.",
									),
								)
						: View.text(""),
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
								.class("branch-dialog-copy")
								.children(
									`All commits on ${plan.branch} are reachable from another branch, tag, or remote-tracking ref.`,
								),
					h.p
						.class("branch-dialog-copy-muted")
						.children("This deletes the local branch reference only."),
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
						.children(`Delete ${plan.branch}`),
				],
			};
		}
		case "refusedCurrentBranch": {
			return {
				title: `Cannot delete ${plan.branch}`,
				body: [
					h.p
						.class("branch-dialog-copy")
						.children(
							`${plan.branch} is the current branch. Switch to another branch before deleting it.`,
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
		case "refusedCheckedOutInWorktree": {
			const paradev = plan.paradevWorkspace;
			const pathLine =
				plan.worktreePath !== null
					? h.p
							.class("branch-dialog-path")
							.attrs({ title: plan.worktreePath })
							.children(plan.worktreePath)
					: View.text("");
			const openInParadev =
				paradev !== null
					? h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-primary")
							.on("click", onOpenInParadev)
							.children("Open in Paradev")
					: View.text("");
			const offer = plan.worktreeDelete;
			if (offer === null) {
				return {
					title: `Cannot delete ${plan.branch}`,
					body: [
						h.p
							.class("branch-dialog-copy")
							.children(
								`${plan.branch} is checked out in worktree ${plan.worktreeName} and cannot be deleted from Canopy.`,
							),
						pathLine,
					],
					actions: [
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", onCancel)
							.children("Close"),
						openInParadev,
					],
				};
			}
			const holder =
				offer.paradevWorkspaceId !== null ? "Paradev workspace" : "worktree";
			return {
				title: `Delete ${plan.branch} and its ${holder}?`,
				body: [
					h.p
						.class("branch-dialog-copy")
						.children(
							`${plan.branch} is checked out in worktree ${plan.worktreeName}. Deleting the branch deletes that ${holder} first.`,
						),
					pathLine,
					h.div
						.class("branch-dialog-warning")
						.attrs({ role: "alert" })
						.children(
							h.strong.children("This cannot be undone"),
							h.p.children(
								`Everything in the ${holder} folder is deleted: uncommitted changes, ignored files such as .env, and any submodule or nested repository with its unpushed commits.`,
							),
							h.p.children(
								offer.unreachableCommitCount > 0
									? formatUnreachableWarning(offer.unreachableCommitCount)
									: `All commits on ${plan.branch} are reachable from another branch, tag, or remote-tracking ref.`,
							),
						),
				],
				actions: [
					h.button
						.attr("type", "button")
						.class("shell-button", "shell-button-ghost")
						.on("click", onCancel)
						.children("Cancel"),
					openInParadev,
					h.button
						.attr("type", "button")
						.class(
							"shell-button",
							"shell-button-danger",
							"shell-button-danger-solid",
						)
						.disabled(busy)
						.on("click", onDeleteWorktree)
						.children(`Delete ${holder} and branch`),
				],
			};
		}
		default: {
			return assertNeverPlan(plan);
		}
	}
}

export function renderDeleteBranchDialogView(
	h: Html.H<DeleteBranchDialogMessage>,
	props: {
		readonly branchName: string;
		readonly phase: "loading" | "ready" | "error";
		readonly plan: LocalBranchDeletePlan | null;
		readonly error: CommandError | null;
		readonly busy: boolean;
		readonly confirmationChanged: boolean;
	},
	handlers: {
		readonly onConfirm: DeleteBranchDialogMessage;
		readonly onOpenInParadev: DeleteBranchDialogMessage;
		readonly onDeleteWorktree: DeleteBranchDialogMessage;
		readonly onCancel: DeleteBranchDialogMessage;
	},
) {
	let title = `Delete ${props.branchName}`;
	let body: ReadonlyArray<View.Content<DeleteBranchDialogMessage>> = [];
	let actions: ReadonlyArray<View.Content<DeleteBranchDialogMessage>> = [];

	if (props.phase === "loading") {
		body = [
			h.p
				.class("branch-dialog-copy")
				.attrs({ role: "status", "aria-live": "polite" })
				.children(`Checking ${props.branchName}\u2026`),
		];
		actions = [
			h.button
				.attr("type", "button")
				.class("shell-button", "shell-button-ghost")
				.on("click", handlers.onCancel)
				.children("Cancel"),
		];
	} else if (props.phase === "error" && props.error !== null) {
		title = `Could not inspect ${props.branchName}`;
		body = [
			renderCommandErrorNotice(h, {
				action: `Inspect branch ${props.branchName}`,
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
			props.busy,
			props.confirmationChanged,
			handlers.onConfirm,
			handlers.onOpenInParadev,
			handlers.onDeleteWorktree,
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
			"aria-labelledby": "delete-branch-dialog-title",
			"data-dialog": "delete-local-branch",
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
								.attrs({ id: "delete-branch-dialog-title" })
								.class("branch-dialog-title")
								.children(title),
						),
					...body,
					h.div.class("branch-dialog-actions").children(...actions),
				),
		);
}
