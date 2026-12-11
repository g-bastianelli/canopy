import type { View } from "effect/ui";
import { type Html, HtmlKeyboard } from "effect/ui/html";
import type { OperationGate } from "../components";
import {
	menuIconCheckout,
	menuIconCreateBranch,
	menuIconTrash,
} from "./branch-context-menu-icons";
import {
	branchContextMenuCheckoutItemRef,
	branchContextMenuCreateItemRef,
	branchContextMenuDeleteItemRef,
	type BranchContextMenuFocusTarget,
	type BranchContextMenuHandlers,
	branchContextMenuRef,
	type BranchContextMenuState,
	BranchContextMenuTarget,
} from "./branch-context-menu-state";

function makeOrderedMenuItemShortcuts<Msg>(
	enabledOrder: ReadonlyArray<BranchContextMenuFocusTarget>,
	current: BranchContextMenuFocusTarget,
	onNavigate: (target: BranchContextMenuFocusTarget) => Msg,
) {
	const fallback = current;
	const first = enabledOrder[0] ?? fallback;
	const last = enabledOrder.at(-1) ?? fallback;
	const index = enabledOrder.indexOf(current);
	const prev =
		index >= 0
			? (enabledOrder[
					(index - 1 + enabledOrder.length) % enabledOrder.length
				] ?? fallback)
			: first;
	const next =
		index >= 0
			? (enabledOrder[(index + 1) % enabledOrder.length] ?? fallback)
			: first;

	return HtmlKeyboard.shortcuts([
		{ key: "ArrowDown", message: onNavigate(next) },
		{ key: "ArrowUp", message: onNavigate(prev) },
		{ key: "Home", message: onNavigate(first) },
		{ key: "End", message: onNavigate(last) },
	]);
}

function busyTitle(gate: OperationGate): string | undefined {
	if (!gate.busy) {
		return undefined;
	}
	const operation =
		gate.operation !== null && gate.operation.trim().length > 0
			? gate.operation
			: "a git operation";
	return `Unavailable while ${operation} is running`;
}

function renderCreateBranchItem<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly commitHash: string;
		readonly commitSubject: string;
		readonly busy: boolean;
		readonly disabledTitle: string | undefined;
		readonly enabledOrder: ReadonlyArray<BranchContextMenuFocusTarget>;
		readonly handlers: BranchContextMenuHandlers<Msg>;
	},
) {
	return h.button
		.ref(branchContextMenuCreateItemRef)
		.attr("type", "button")
		.class("context-menu-item")
		.attrs({
			role: "menuitem",
			"data-branch-action": "create-branch",
			...(options.disabledTitle !== undefined
				? { title: options.disabledTitle }
				: {}),
		})
		.disabled(options.busy)
		.on(
			"click",
			options.handlers.onCreateBranch(
				options.commitHash,
				options.commitSubject,
			),
		)
		.on(
			"keydown",
			makeOrderedMenuItemShortcuts(
				options.enabledOrder,
				"create",
				options.handlers.onNavigate,
			),
			{ preventDefault: true },
		)
		.children(menuIconCreateBranch(h), "Create branch here\u2026");
}

function renderCheckoutItem<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly label: string;
		readonly disabled: boolean;
		readonly title: string | undefined;
		readonly onClick: Msg;
		readonly enabledOrder: ReadonlyArray<BranchContextMenuFocusTarget>;
		readonly onNavigate: (target: BranchContextMenuFocusTarget) => Msg;
	},
) {
	return h.button
		.ref(branchContextMenuCheckoutItemRef)
		.attr("type", "button")
		.class("context-menu-item")
		.attrs({
			role: "menuitem",
			"data-branch-action": "checkout-branch",
			...(options.title !== undefined ? { title: options.title } : {}),
		})
		.disabled(options.disabled)
		.on("click", options.onClick)
		.on(
			"keydown",
			makeOrderedMenuItemShortcuts(
				options.enabledOrder,
				"checkout",
				options.onNavigate,
			),
			{ preventDefault: true },
		)
		.children(menuIconCheckout(h), `Checkout ${options.label}`);
}

export function renderBranchContextMenu<Msg>(
	h: Html.H<Msg>,
	menu: BranchContextMenuState,
	gate: OperationGate,
	handlers: BranchContextMenuHandlers<Msg>,
): View.Content<Msg> {
	const disabledTitle = busyTitle(gate);
	const clampedLeft = `max(8px, min(${Math.round(menu.x)}px, calc(100vw - 288px)))`;
	const clampedTop = `max(8px, min(${Math.round(menu.y)}px, calc(100vh - 150px)))`;

	const menuItems = BranchContextMenuTarget.match(menu.target, {
		Commit: ({ commitHash, commitSubject }) => [
			renderCreateBranchItem(h, {
				commitHash,
				commitSubject,
				busy: gate.busy,
				disabledTitle,
				enabledOrder: ["create"],
				handlers,
			}),
		],
		LocalBranch: ({
			branchName,
			isCurrentHead,
			isLossyName,
			commitHash,
			commitSubject,
		}) => {
			const actionDisabled = gate.busy || isLossyName;
			const lossyTitle = isLossyName
				? "This branch name contains non-UTF-8 bytes and cannot be acted on safely by display name"
				: disabledTitle;
			const enabledOrder: ReadonlyArray<BranchContextMenuFocusTarget> =
				isLossyName
					? ["create"]
					: isCurrentHead
						? ["delete", "create"]
						: ["checkout", "create", "delete"];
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
						"delete",
						handlers.onNavigate,
					),
					{ preventDefault: true },
				)
				.children(menuIconTrash(h), `Delete ${branchName}`);
			const separator = h.div
				.class("context-menu-separator")
				.attrs({ role: "separator" })
				.children("");

			if (isCurrentHead) {
				return [deleteBtn, separator, createBtn];
			}
			const checkoutBtn = renderCheckoutItem(h, {
				label: branchName,
				disabled: actionDisabled,
				title: lossyTitle,
				onClick: handlers.onCheckoutLocalBranch(branchName, isLossyName),
				enabledOrder,
				onNavigate: handlers.onNavigate,
			});
			return [checkoutBtn, createBtn, separator, deleteBtn];
		},
		RemoteBranch: ({
			remote,
			branch,
			displayName,
			hasLocalBranch,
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
			const enabledOrder: ReadonlyArray<BranchContextMenuFocusTarget> =
				isLossyName || hasLocalBranch ? ["create"] : ["checkout", "create"];
			return [
				renderCheckoutItem(h, {
					label: displayName,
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
				h.div
					.class("context-menu-separator")
					.attrs({ role: "separator" })
					.children(""),
				renderCreateBranchItem(h, {
					commitHash,
					commitSubject,
					busy: gate.busy,
					disabledTitle,
					enabledOrder,
					handlers,
				}),
			];
		},
	});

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
			.style({ left: clampedLeft, top: clampedTop })
			.children(...menuItems),
	);
}
