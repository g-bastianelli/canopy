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
	branchContextMenuDeleteRemoteItemRef,
	BranchContextMenuFocusTarget,
	type BranchContextMenuHandlers,
	type RemoteBranchMenuEntry,
} from "./branch-context-menu-state";

function focusTargetKey(target: BranchContextMenuFocusTarget): string {
	return BranchContextMenuFocusTarget.match(target, {
		Checkout: () => "checkout",
		Create: () => "create",
		DeleteLocal: () => "delete-local",
		DeleteRemote: ({ index }) => `delete-remote:${index}`,
		Merge: () => "merge",
		Rebase: () => "rebase",
		InteractiveRebase: () => "interactive-rebase",
		CherryPick: () => "cherry-pick",
	});
}

export function makeOrderedMenuItemShortcuts<Msg>(
	enabledOrder: ReadonlyArray<BranchContextMenuFocusTarget>,
	current: BranchContextMenuFocusTarget,
	onNavigate: (target: BranchContextMenuFocusTarget) => Msg,
) {
	const fallback = current;
	const first = enabledOrder[0] ?? fallback;
	const last = enabledOrder.at(-1) ?? fallback;
	const currentKey = focusTargetKey(current);
	const index = enabledOrder.findIndex(
		(candidate) => focusTargetKey(candidate) === currentKey,
	);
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

export function busyTitle(gate: OperationGate): string | undefined {
	if (!gate.busy) {
		return undefined;
	}
	const operation =
		gate.operation !== null && gate.operation.trim().length > 0
			? gate.operation
			: "a git operation";
	return `Unavailable while ${operation} is running`;
}

export function renderCreateBranchItem<Msg>(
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
				BranchContextMenuFocusTarget.Create(),
				options.handlers.onNavigate,
			),
			{ preventDefault: true },
		)
		.children(menuIconCreateBranch(h), "Create branch here\u2026");
}

export function renderCheckoutItem<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly action: "checkout-branch" | "open-worktree";
		readonly text: string;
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
			"data-branch-action": options.action,
			...(options.title !== undefined ? { title: options.title } : {}),
		})
		.disabled(options.disabled)
		.on("click", options.onClick)
		.on(
			"keydown",
			makeOrderedMenuItemShortcuts(
				options.enabledOrder,
				BranchContextMenuFocusTarget.Checkout(),
				options.onNavigate,
			),
			{ preventDefault: true },
		)
		.children(menuIconCheckout(h), options.text);
}

export function renderRemoteDeleteEntry<Msg>(
	h: Html.H<Msg>,
	entry: RemoteBranchMenuEntry,
	index: number,
	options: {
		readonly busy: boolean;
		readonly disabledTitle: string | undefined;
		readonly enabledOrder: ReadonlyArray<BranchContextMenuFocusTarget>;
		readonly handlers: BranchContextMenuHandlers<Msg>;
	},
): View.Content<Msg> {
	if (entry.isDefault) {
		return h.div
			.key(`remote-default:${index}:${entry.displayName}`)
			.class("context-menu-note")
			.attrs({
				role: "note",
				"data-branch-action": "delete-remote-branch-refused-default",
				"data-remote-branch": entry.displayName,
			})
			.children(
				`${entry.displayName} is the default branch of ${entry.remote} and cannot be deleted.`,
			);
	}
	const disabled = options.busy || entry.isLossyName;
	const title = entry.isLossyName
		? "This remote branch name contains non-UTF-8 bytes and cannot be acted on safely by display name"
		: options.disabledTitle;
	return h.button
		.key(`remote-delete:${index}:${entry.displayName}`)
		.ref(branchContextMenuDeleteRemoteItemRef(index))
		.attr("type", "button")
		.class("context-menu-item", "context-menu-item-danger")
		.attrs({
			role: "menuitem",
			"data-branch-action": "delete-remote-branch",
			"data-remote-branch": entry.displayName,
			...(title !== undefined ? { title } : {}),
		})
		.disabled(disabled)
		.on(
			"click",
			options.handlers.onDeleteRemoteBranch(
				entry.remote,
				entry.branch,
				entry.isLossyName,
			),
		)
		.on(
			"keydown",
			makeOrderedMenuItemShortcuts(
				options.enabledOrder,
				BranchContextMenuFocusTarget.DeleteRemote({ index }),
				options.handlers.onNavigate,
			),
			{ preventDefault: true },
		)
		.children(menuIconTrash(h), `Delete ${entry.displayName}`);
}
