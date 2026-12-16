import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { OperationGate } from "../components";
import { menuIconTrash } from "./branch-context-menu-icons";
import {
	branchHistoryBlocker,
	canCherryPickCommit,
	canInteractiveRebaseTarget,
	renderBranchHistoryItems,
	renderCherryPickItem,
	renderInteractiveRebaseItem,
} from "./branch-context-menu-history-items";
import {
	busyTitle,
	makeOrderedMenuItemShortcuts,
	renderCheckoutItem,
	renderCreateBranchItem,
	renderRemoteDeleteEntry,
} from "./branch-context-menu-items";
import {
	branchContextMenuDeleteItemRef,
	BranchContextMenuFocusTarget,
	type BranchContextMenuHandlers,
	type BranchContextMenuHistoryContext,
	branchContextMenuRef,
	type BranchContextMenuState,
	BranchContextMenuTarget,
	type RemoteBranchMenuEntry,
} from "./branch-context-menu-state";

export function renderBranchContextMenu<Msg>(
	h: Html.H<Msg>,
	menu: BranchContextMenuState,
	gate: OperationGate,
	handlers: BranchContextMenuHandlers<Msg>,
	history: BranchContextMenuHistoryContext,
): View.Content<Msg> {
	const disabledTitle = busyTitle(gate);
	const clampedLeft = `max(8px, min(${Math.round(menu.x)}px, calc(100vw - 288px)))`;
	const separator = () =>
		h.div
			.class("context-menu-separator")
			.attrs({ role: "separator" })
			.children("");

	const menuItems = BranchContextMenuTarget.match(menu.target, {
		Commit: ({ commitHash, commitSubject }) => {
			const enabledOrder = [
				BranchContextMenuFocusTarget.Create(),
				...(canInteractiveRebaseTarget(history)
					? [BranchContextMenuFocusTarget.InteractiveRebase()]
					: []),
				...(canCherryPickCommit(history, commitHash)
					? [BranchContextMenuFocusTarget.CherryPick()]
					: []),
			];
			return [
				renderCreateBranchItem(h, {
					commitHash,
					commitSubject,
					busy: gate.busy,
					disabledTitle,
					enabledOrder,
					handlers,
				}),
				renderInteractiveRebaseItem(
					h,
					{
						baseCommit: commitHash,
						baseLabel: commitHash.slice(0, 7),
					},
					{ gate, history, enabledOrder, handlers },
				),
				renderCherryPickItem(h, commitHash, {
					gate,
					history,
					enabledOrder,
					handlers,
				}),
			];
		},
		LocalBranch: ({
			branchName,
			isCurrentHead,
			isLossyName,
			remoteBranches,
			worktree,
			commitHash,
			commitSubject,
		}) => {
			const actionDisabled = gate.busy || isLossyName;
			const lossyTitle = isLossyName
				? "This branch name contains non-UTF-8 bytes and cannot be acted on safely by display name"
				: disabledTitle;
			const enabledRemoteDeletes = remoteBranches.flatMap((entry, index) =>
				entry.isDefault || entry.isLossyName
					? []
					: [BranchContextMenuFocusTarget.DeleteRemote({ index })],
			);
			const historyTargets = [
				...(branchHistoryBlocker(history, isLossyName) === null
					? [
							BranchContextMenuFocusTarget.Merge(),
							BranchContextMenuFocusTarget.Rebase(),
						]
					: []),
				...(canInteractiveRebaseTarget(history)
					? [BranchContextMenuFocusTarget.InteractiveRebase()]
					: []),
			];
			const enabledOrder: ReadonlyArray<BranchContextMenuFocusTarget> =
				isCurrentHead
					? [
							...(isLossyName
								? []
								: [BranchContextMenuFocusTarget.DeleteLocal()]),
							...enabledRemoteDeletes,
							BranchContextMenuFocusTarget.Create(),
						]
					: [
							...(isLossyName ? [] : [BranchContextMenuFocusTarget.Checkout()]),
							BranchContextMenuFocusTarget.Create(),
							...historyTargets,
							...(isLossyName
								? []
								: [BranchContextMenuFocusTarget.DeleteLocal()]),
							...enabledRemoteDeletes,
						];
			const createBtn = renderCreateBranchItem(h, {
				commitHash,
				commitSubject,
				busy: gate.busy,
				disabledTitle,
				enabledOrder,
				handlers,
			});
			const deleteBtn = h.button
				.ref(branchContextMenuDeleteItemRef)
				.attr("type", "button")
				.class("context-menu-item", "context-menu-item-danger")
				.attrs({
					role: "menuitem",
					"data-branch-action": "delete-local-branch",
					...(lossyTitle !== undefined ? { title: lossyTitle } : {}),
				})
				.disabled(actionDisabled)
				.on("click", handlers.onDeleteLocalBranch(branchName, isLossyName))
				.on(
					"keydown",
					makeOrderedMenuItemShortcuts(
						enabledOrder,
						BranchContextMenuFocusTarget.DeleteLocal(),
						handlers.onNavigate,
					),
					{ preventDefault: true },
				)
				.children(menuIconTrash(h), `Delete ${branchName}`);
			const remoteDeleteEntries = remoteBranches.map((entry, index) =>
				renderRemoteDeleteEntry(h, entry, index, {
					busy: gate.busy,
					disabledTitle,
					enabledOrder,
					handlers,
				}),
			);
			if (isCurrentHead) {
				return [deleteBtn, ...remoteDeleteEntries, separator(), createBtn];
			}
			const checkoutBtn = renderCheckoutItem(h, {
				// Git refuses to check out a branch that another worktree holds.
				...(worktree === undefined
					? {
							action: "checkout-branch",
							text: `Checkout ${branchName}`,
							onClick: handlers.onCheckoutLocalBranch(branchName, isLossyName),
							disabled: actionDisabled,
							title: lossyTitle,
						}
					: {
							action: "open-worktree",
							text: `Open worktree ${worktree.name}`,
							onClick: handlers.onOpenWorktree(worktree),
							disabled: false,
							title: undefined,
						}),
				enabledOrder,
				onNavigate: handlers.onNavigate,
			});
			return [
				checkoutBtn,
				createBtn,
				separator(),
				...renderBranchHistoryItems(
					h,
					{
						branchRef: `refs/heads/${branchName}`,
						displayName: branchName,
						commitHash,
						isLossyName,
					},
					{ gate, history, enabledOrder, handlers },
				),
				renderInteractiveRebaseItem(
					h,
					{ baseCommit: commitHash, baseLabel: branchName },
					{ gate, history, enabledOrder, handlers },
				),
				separator(),
				deleteBtn,
				...remoteDeleteEntries,
			];
		},
		RemoteBranch: ({
			remote,
			branch,
			displayName,
			hasLocalBranch,
			isDefault,
			isLossyName,
			commitHash,
			commitSubject,
		}) => {
			const checkoutDisabled = gate.busy || isLossyName || hasLocalBranch;
			const checkoutTitle = isLossyName
				? "This remote branch name contains non-UTF-8 bytes and cannot be checked out safely by display name"
				: hasLocalBranch
					? `Local branch '${branch}' already exists`
					: disabledTitle;
			const canCheckout = !isLossyName && !hasLocalBranch;
			const canDeleteRemote = !isDefault && !isLossyName;
			const enabledOrder: ReadonlyArray<BranchContextMenuFocusTarget> = [
				...(canCheckout ? [BranchContextMenuFocusTarget.Checkout()] : []),
				BranchContextMenuFocusTarget.Create(),
				...(branchHistoryBlocker(history, isLossyName) === null
					? [
							BranchContextMenuFocusTarget.Merge(),
							BranchContextMenuFocusTarget.Rebase(),
						]
					: []),
				...(canInteractiveRebaseTarget(history)
					? [BranchContextMenuFocusTarget.InteractiveRebase()]
					: []),
				...(canDeleteRemote
					? [BranchContextMenuFocusTarget.DeleteRemote({ index: 0 })]
					: []),
			];
			const remoteEntry: RemoteBranchMenuEntry = {
				remote,
				branch,
				displayName,
				isDefault,
				isLossyName,
			};
			return [
				renderCheckoutItem(h, {
					action: "checkout-branch",
					text: `Checkout ${displayName}`,
					disabled: checkoutDisabled,
					title: checkoutTitle,
					onClick: handlers.onCheckoutRemoteBranch(
						remote,
						branch,
						isLossyName,
						hasLocalBranch,
					),
					enabledOrder,
					onNavigate: handlers.onNavigate,
				}),
				renderCreateBranchItem(h, {
					commitHash,
					commitSubject,
					busy: gate.busy,
					disabledTitle,
					enabledOrder,
					handlers,
				}),
				separator(),
				...renderBranchHistoryItems(
					h,
					{
						branchRef: `refs/remotes/${remote}/${branch}`,
						displayName,
						commitHash,
						isLossyName,
					},
					{ gate, history, enabledOrder, handlers },
				),
				renderInteractiveRebaseItem(
					h,
					{ baseCommit: commitHash, baseLabel: displayName },
					{ gate, history, enabledOrder, handlers },
				),
				separator(),
				renderRemoteDeleteEntry(h, remoteEntry, 0, {
					busy: gate.busy,
					disabledTitle,
					enabledOrder,
					handlers,
				}),
			];
		},
	});

	const estimatedHeight = Math.min(
		Math.max(menuItems.length * 36 + 24, 150),
		460,
	);
	const clampedTop = `max(8px, min(${Math.round(menu.y)}px, calc(100vh - ${estimatedHeight}px)))`;
	const maxMenuHeight = `calc(100vh - ${clampedTop} - 8px)`;

	return h.div.class("context-menu-layer").children(
		h.div
			.class("context-menu-backdrop")
			.attrs({ "aria-hidden": "true" })
			.on("click", handlers.onClose)
			.on("contextmenu", () => handlers.onClose, { preventDefault: true })
			.children(""),
		h.div
			.ref(branchContextMenuRef)
			.class("context-menu")
			.attrs({
				role: "menu",
				tabindex: "-1",
				"aria-label": "Branch and commit actions",
			})
			.style({ left: clampedLeft, top: clampedTop, maxHeight: maxMenuHeight })
			.children(...menuItems),
	);
}
