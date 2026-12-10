import { Schema } from "effect";
import { Command, UiSchema, type View } from "effect/ui";
import { Html, HtmlCommand, HtmlKeyboard } from "effect/ui/html";
import {
	type OperationGate,
	readOperationGate,
	type OperationStateValue,
} from "../components";

const branchContextMenuRef = Html.ref("BranchContextMenu", "div");
const branchContextMenuDeleteItemRef = Html.ref(
	"BranchContextMenuDeleteItem",
	"button",
);
const branchContextMenuCreateItemRef = Html.ref(
	"BranchContextMenuCreateItem",
	"button",
);

type BranchContextMenuFocusTarget = "delete" | "create";

export const BranchContextMenuTarget = UiSchema.TaggedEnum({
	Commit: {
		commitHash: Schema.String,
		commitSubject: Schema.String,
	},
	LocalBranch: {
		branchName: Schema.String,
		isLossyName: Schema.Boolean,
		commitHash: Schema.String,
		commitSubject: Schema.String,
	},
});
export type BranchContextMenuTarget = typeof BranchContextMenuTarget.Type;

export const BranchContextMenuState = Schema.Struct({
	target: BranchContextMenuTarget,
	x: Schema.Finite,
	y: Schema.Finite,
});
export type BranchContextMenuState = typeof BranchContextMenuState.Type;

export interface BranchContextMenuHandlers<Msg> {
	readonly onClose: Msg;
	readonly onNavigate: (target: BranchContextMenuFocusTarget) => Msg;
	readonly onCreateBranch: (commitHash: string, commitSubject: string) => Msg;
	readonly onDeleteLocalBranch: (
		branchName: string,
		isLossyName: boolean,
	) => Msg;
}

export function focusBranchContextMenuCommand(
	operations: OperationStateValue,
	repositoryId: string,
	menuTarget: BranchContextMenuTarget,
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return HtmlCommand.Focus.make({ ref: branchContextMenuRef }).pipe(
			Command.asNoop,
		);
	}
	const ref = BranchContextMenuTarget.match(menuTarget, {
		Commit: () => branchContextMenuCreateItemRef,
		LocalBranch: ({ isLossyName }) =>
			isLossyName
				? branchContextMenuCreateItemRef
				: branchContextMenuDeleteItemRef,
	});
	return HtmlCommand.Focus.make({ ref }).pipe(Command.asNoop);
}

export function focusBranchContextMenuItemCommand(
	target: BranchContextMenuFocusTarget,
) {
	const ref =
		target === "delete"
			? branchContextMenuDeleteItemRef
			: branchContextMenuCreateItemRef;
	return HtmlCommand.Focus.make({ ref }).pipe(Command.asNoop);
}

function makeMenuItemShortcuts<Msg>(
	firstTarget: BranchContextMenuFocusTarget,
	otherTarget: BranchContextMenuFocusTarget,
	lastTarget: BranchContextMenuFocusTarget,
	onNavigate: (target: BranchContextMenuFocusTarget) => Msg,
) {
	return HtmlKeyboard.shortcuts([
		{ key: "ArrowDown", message: onNavigate(otherTarget) },
		{ key: "ArrowUp", message: onNavigate(otherTarget) },
		{ key: "Home", message: onNavigate(firstTarget) },
		{ key: "End", message: onNavigate(lastTarget) },
	]);
}

function menuIconCreateBranch<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("context-menu-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "13",
			height: "13",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.circle.attrs({
				cx: "4.5",
				cy: "3.5",
				r: "1.6",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.circle.attrs({
				cx: "11.5",
				cy: "6",
				r: "1.6",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.circle.attrs({
				cx: "4.5",
				cy: "12.5",
				r: "1.6",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.path.attrs({
				d: "M4.5 5.1v5.8M11.5 7.6v.9a2 2 0 0 1-2 2h-5",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
			}),
		);
}

function menuIconTrash<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("context-menu-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "13",
			height: "13",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M3 4.5h10M6.2 4.5V3.1a.6.6 0 0 1 .6-.6h2.4a.6.6 0 0 1 .6.6v1.4M4.8 4.5l.6 8.2a.8.8 0 0 0 .8.8h3.6a.8.8 0 0 0 .8-.8l.6-8.2",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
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

export function renderBranchContextMenu<Msg>(
	h: Html.H<Msg>,
	menu: BranchContextMenuState,
	gate: OperationGate,
	handlers: BranchContextMenuHandlers<Msg>,
): View.Content<Msg> {
	const disabledTitle = busyTitle(gate);
	const clampedLeft = `max(8px, min(${Math.round(menu.x)}px, calc(100vw - 288px)))`;
	const clampedTop = `max(8px, min(${Math.round(menu.y)}px, calc(100vh - 120px)))`;

	const menuItems = BranchContextMenuTarget.match(menu.target, {
		Commit: ({ commitHash, commitSubject }) => {
			const createBtn = h.button
				.ref(branchContextMenuCreateItemRef)
				.attr("type", "button")
				.class("context-menu-item")
				.attrs({
					role: "menuitem",
					"data-branch-action": "create-branch",
					...(disabledTitle !== undefined ? { title: disabledTitle } : {}),
				})
				.disabled(gate.busy)
				.on("click", handlers.onCreateBranch(commitHash, commitSubject))
				.on(
					"keydown",
					makeMenuItemShortcuts(
						"create",
						"create",
						"create",
						handlers.onNavigate,
					),
					{ preventDefault: true },
				)
				.children(menuIconCreateBranch(h), "Create branch here\u2026");
			return [createBtn];
		},
		LocalBranch: ({ branchName, isLossyName, commitHash, commitSubject }) => {
			const deleteDisabled = gate.busy || isLossyName;
			const firstEnabled: BranchContextMenuFocusTarget = deleteDisabled
				? "create"
				: "delete";
			const deleteTitle = isLossyName
				? "This branch name contains non-UTF-8 bytes and cannot be deleted safely by display name"
				: disabledTitle;
			const deleteBtn = h.button
				.ref(branchContextMenuDeleteItemRef)
				.attr("type", "button")
				.class("context-menu-item", "context-menu-item-danger")
				.attrs({
					role: "menuitem",
					"data-branch-action": "delete-local-branch",
					...(deleteTitle !== undefined ? { title: deleteTitle } : {}),
				})
				.disabled(deleteDisabled)
				.on("click", handlers.onDeleteLocalBranch(branchName, isLossyName))
				.on(
					"keydown",
					makeMenuItemShortcuts(
						"delete",
						"create",
						"create",
						handlers.onNavigate,
					),
					{ preventDefault: true },
				)
				.children(menuIconTrash(h), `Delete ${branchName}`);
			const createBtn = h.button
				.ref(branchContextMenuCreateItemRef)
				.attr("type", "button")
				.class("context-menu-item")
				.attrs({
					role: "menuitem",
					"data-branch-action": "create-branch",
					...(disabledTitle !== undefined ? { title: disabledTitle } : {}),
				})
				.disabled(gate.busy)
				.on("click", handlers.onCreateBranch(commitHash, commitSubject))
				.on(
					"keydown",
					makeMenuItemShortcuts(
						firstEnabled,
						firstEnabled,
						"create",
						handlers.onNavigate,
					),
					{ preventDefault: true },
				)
				.children(menuIconCreateBranch(h), "Create branch here\u2026");
			return [
				deleteBtn,
				h.div
					.class("context-menu-separator")
					.attrs({ role: "separator" })
					.children(""),
				createBtn,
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
