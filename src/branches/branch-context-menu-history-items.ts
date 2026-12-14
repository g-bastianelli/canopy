import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { OperationGate } from "../components";
import {
	menuIconCherryPick,
	menuIconMerge,
	menuIconRebase,
} from "./branch-context-menu-icons";
import {
	busyTitle,
	makeOrderedMenuItemShortcuts,
} from "./branch-context-menu-items";
import {
	branchContextMenuCherryPickItemRef,
	branchContextMenuInteractiveRebaseItemRef,
	branchContextMenuMergeItemRef,
	branchContextMenuRebaseItemRef,
	BranchContextMenuFocusTarget,
	type BranchContextMenuHandlers,
	type BranchContextMenuHistoryContext,
} from "./branch-context-menu-state";

interface HistoryItemOptions<Msg> {
	readonly gate: OperationGate;
	readonly history: BranchContextMenuHistoryContext;
	readonly enabledOrder: ReadonlyArray<BranchContextMenuFocusTarget>;
	readonly handlers: BranchContextMenuHandlers<Msg>;
}

/** Why merge and rebase cannot start from this menu, or `null` when they can. */
export function branchHistoryBlocker(
	history: BranchContextMenuHistoryContext,
	isLossyName: boolean,
): string | null {
	if (history.operationInProgress !== null) {
		return `Finish or abort the ${history.operationInProgress} in progress first`;
	}
	if (
		history.currentBranch === null ||
		history.currentBranchRef === null ||
		history.headCommit === null
	) {
		return "Check out a branch first";
	}
	if (isLossyName) {
		return "This branch name contains non-UTF-8 bytes and cannot be acted on safely by display name";
	}
	return null;
}

function cherryPickBlocker(
	history: BranchContextMenuHistoryContext,
): string | null {
	if (history.operationInProgress !== null) {
		return `Finish or abort the ${history.operationInProgress} in progress first`;
	}
	if (history.headIsLossyBranch) {
		return "The current branch name contains non-UTF-8 bytes and cannot be acted on safely by display name";
	}
	return history.headCommit === null
		? "The current branch has no commit yet"
		: null;
}

function renderHistoryItem<Msg>(
	h: Html.H<Msg>,
	item: {
		readonly ref: typeof branchContextMenuMergeItemRef;
		readonly action: string;
		readonly focusTarget: BranchContextMenuFocusTarget;
		readonly icon: View.Content<Msg>;
		readonly label: string;
		readonly blocker: string | null;
		readonly onClick: Msg;
	},
	options: HistoryItemOptions<Msg>,
) {
	const title = busyTitle(options.gate) ?? item.blocker ?? undefined;
	return h.button
		.ref(item.ref)
		.attr("type", "button")
		.class("context-menu-item")
		.attrs({
			role: "menuitem",
			"data-branch-action": item.action,
			...(title !== undefined ? { title } : {}),
		})
		.disabled(options.gate.busy || item.blocker !== null)
		.on("click", item.onClick)
		.on(
			"keydown",
			makeOrderedMenuItemShortcuts(
				options.enabledOrder,
				item.focusTarget,
				options.handlers.onNavigate,
			),
			{ preventDefault: true },
		)
		.children(item.icon, item.label);
}

/** "Merge … into …" and "Rebase … onto …" for a branch label (AC-055, AC-056, AC-071). */
export function renderBranchHistoryItems<Msg>(
	h: Html.H<Msg>,
	target: {
		readonly branchRef: string;
		readonly displayName: string;
		readonly commitHash: string;
		readonly isLossyName: boolean;
	},
	options: HistoryItemOptions<Msg>,
): ReadonlyArray<View.Content<Msg>> {
	const blocker = branchHistoryBlocker(options.history, target.isLossyName);
	const current = options.history.currentBranch ?? "the current branch";
	const expectedHeadRef = options.history.currentBranchRef ?? "";
	const expectedHeadOid = options.history.headCommit ?? "";
	return [
		renderHistoryItem(
			h,
			{
				ref: branchContextMenuMergeItemRef,
				action: "merge-branch",
				focusTarget: BranchContextMenuFocusTarget.Merge(),
				icon: menuIconMerge(h),
				label: `Merge ${target.displayName} into ${current}`,
				blocker,
				onClick: options.handlers.onMerge(
					target.branchRef,
					target.displayName,
					target.commitHash,
					expectedHeadRef,
					expectedHeadOid,
				),
			},
			options,
		),
		renderHistoryItem(
			h,
			{
				ref: branchContextMenuRebaseItemRef,
				action: "rebase-branch",
				focusTarget: BranchContextMenuFocusTarget.Rebase(),
				icon: menuIconRebase(h),
				label: `Rebase ${current} onto ${target.displayName}`,
				blocker,
				onClick: options.handlers.onRebase(
					target.branchRef,
					target.displayName,
					target.commitHash,
					expectedHeadRef,
					expectedHeadOid,
				),
			},
			options,
		),
	];
}

export function canInteractiveRebaseTarget(
	history: BranchContextMenuHistoryContext,
): boolean {
	return (
		history.targetIsHeadAncestor &&
		branchHistoryBlocker(history, false) === null
	);
}

/** "Interactive rebase from …" for an ancestor of HEAD (AC-058, AC-071). */
export function renderInteractiveRebaseItem<Msg>(
	h: Html.H<Msg>,
	target: {
		readonly baseCommit: string;
		readonly baseLabel: string;
	},
	options: HistoryItemOptions<Msg>,
): View.Content<Msg> {
	if (!options.history.targetIsHeadAncestor) {
		return View.text("");
	}
	return renderHistoryItem(
		h,
		{
			ref: branchContextMenuInteractiveRebaseItemRef,
			action: "interactive-rebase",
			focusTarget: BranchContextMenuFocusTarget.InteractiveRebase(),
			icon: menuIconRebase(h),
			label: `Interactive rebase from ${target.baseLabel}\u2026`,
			blocker: branchHistoryBlocker(options.history, false),
			onClick: options.handlers.onInteractiveRebase(
				target.baseCommit,
				target.baseLabel,
				options.history.currentBranchRef ?? "",
				options.history.headCommit ?? "",
			),
		},
		options,
	);
}

export function canCherryPickCommit(
	history: BranchContextMenuHistoryContext,
	commitHash: string,
): boolean {
	return (
		!history.targetIsMergeCommit &&
		history.headCommit !== commitHash &&
		cherryPickBlocker(history) === null
	);
}

/** "Cherry-pick …" for a commit row; a merge commit gets the reason instead (AC-057, AC-077). */
export function renderCherryPickItem<Msg>(
	h: Html.H<Msg>,
	commitHash: string,
	options: HistoryItemOptions<Msg>,
): View.Content<Msg> {
	if (options.history.headCommit === commitHash) {
		return View.text("");
	}
	if (options.history.targetIsMergeCommit) {
		return h.div
			.class("context-menu-note")
			.attrs({
				role: "note",
				"data-branch-action": "cherry-pick-refused-merge",
			})
			.children(
				"Merge commits cannot be cherry-picked: picking one needs a choice of mainline parent.",
			);
	}
	return renderHistoryItem(
		h,
		{
			ref: branchContextMenuCherryPickItemRef,
			action: "cherry-pick-commit",
			focusTarget: BranchContextMenuFocusTarget.CherryPick(),
			icon: menuIconCherryPick(h),
			label: `Cherry-pick ${commitHash.slice(0, 7)}`,
			blocker: cherryPickBlocker(options.history),
			onClick: options.handlers.onCherryPick(
				commitHash,
				options.history.currentBranchRef,
				options.history.headCommit ?? "",
			),
		},
		options,
	);
}
