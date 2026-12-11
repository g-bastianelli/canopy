import { Schema } from "effect";
import { Command, UiSchema, type View } from "effect/ui";
import { Html, HtmlCommand, HtmlKeyboard } from "effect/ui/html";
import {
	type OperationGate,
	readOperationGate,
	type OperationStateValue,
} from "../components";

const stashContextMenuRef = Html.ref("StashContextMenu", "div");
const stashContextMenuCreateItemRef = Html.ref(
	"StashContextMenuCreateItem",
	"button",
);
const stashContextMenuApplyItemRef = Html.ref(
	"StashContextMenuApplyItem",
	"button",
);
const stashContextMenuPopItemRef = Html.ref(
	"StashContextMenuPopItem",
	"button",
);
const stashContextMenuDropItemRef = Html.ref(
	"StashContextMenuDropItem",
	"button",
);

export const StashContextMenuFocusTargetSchema = Schema.Literals([
	"stash",
	"apply",
	"pop",
	"drop",
]);
export type StashContextMenuFocusTarget =
	typeof StashContextMenuFocusTargetSchema.Type;

export const StashContextMenuTarget = UiSchema.TaggedEnum({
	WorkingCopy: {
		changedFileCount: Schema.Finite,
	},
	Stash: {
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.String,
	},
});
export type StashContextMenuTarget = typeof StashContextMenuTarget.Type;

export const StashContextMenuState = Schema.Struct({
	target: StashContextMenuTarget,
	x: Schema.Finite,
	y: Schema.Finite,
});
export type StashContextMenuState = typeof StashContextMenuState.Type;

export interface StashContextMenuHandlers<Msg> {
	readonly onClose: Msg;
	readonly onNavigate: (target: StashContextMenuFocusTarget) => Msg;
	readonly onCreateStash: Msg;
	readonly onApplyStash: (
		stashHash: string,
		stashSelector: string | null,
		stashMessage: string,
	) => Msg;
	readonly onPopStash: (
		stashHash: string,
		stashSelector: string | null,
		stashMessage: string,
	) => Msg;
	readonly onDropStash: (
		stashHash: string,
		stashSelector: string | null,
		stashMessage: string,
	) => Msg;
}

export function focusStashContextMenuCommand(
	operations: OperationStateValue,
	repositoryId: string,
	target: StashContextMenuTarget,
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return HtmlCommand.Focus.make({ ref: stashContextMenuRef }).pipe(
			Command.asNoop,
		);
	}
	const ref = StashContextMenuTarget.match(target, {
		WorkingCopy: () => stashContextMenuCreateItemRef,
		Stash: () => stashContextMenuApplyItemRef,
	});
	return HtmlCommand.Focus.make({ ref }).pipe(Command.asNoop);
}

function assertNeverFocusTarget(value: never): never {
	throw new Error(`Unexpected stash focus target: ${JSON.stringify(value)}`);
}

export function focusStashContextMenuItemCommand(
	target: StashContextMenuFocusTarget,
) {
	switch (target) {
		case "stash": {
			return HtmlCommand.Focus.make({
				ref: stashContextMenuCreateItemRef,
			}).pipe(Command.asNoop);
		}
		case "apply": {
			return HtmlCommand.Focus.make({
				ref: stashContextMenuApplyItemRef,
			}).pipe(Command.asNoop);
		}
		case "pop": {
			return HtmlCommand.Focus.make({
				ref: stashContextMenuPopItemRef,
			}).pipe(Command.asNoop);
		}
		case "drop": {
			return HtmlCommand.Focus.make({
				ref: stashContextMenuDropItemRef,
			}).pipe(Command.asNoop);
		}
		default: {
			return assertNeverFocusTarget(target);
		}
	}
}

function makeMenuItemShortcuts<Msg>(
	prevTarget: StashContextMenuFocusTarget,
	nextTarget: StashContextMenuFocusTarget,
	firstTarget: StashContextMenuFocusTarget,
	lastTarget: StashContextMenuFocusTarget,
	onNavigate: (target: StashContextMenuFocusTarget) => Msg,
) {
	return HtmlKeyboard.shortcuts([
		{ key: "ArrowUp", message: onNavigate(prevTarget) },
		{ key: "ArrowDown", message: onNavigate(nextTarget) },
		{ key: "Home", message: onNavigate(firstTarget) },
		{ key: "End", message: onNavigate(lastTarget) },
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

export function renderStashContextMenu<Msg>(
	h: Html.H<Msg>,
	menu: StashContextMenuState,
	gate: OperationGate,
	handlers: StashContextMenuHandlers<Msg>,
): View.Content<Msg> {
	const disabledTitle = busyTitle(gate);
	const clampedLeft = `max(8px, min(${Math.round(menu.x)}px, calc(100vw - 288px)))`;
	const clampedTop = `max(8px, min(${Math.round(menu.y)}px, calc(100vh - 150px)))`;

	const menuItems = StashContextMenuTarget.match(menu.target, {
		WorkingCopy: ({ changedFileCount }) => {
			const disabled = gate.busy || changedFileCount <= 0;
			return [
				h.button
					.ref(stashContextMenuCreateItemRef)
					.attr("type", "button")
					.class("context-menu-item")
					.attrs({
						role: "menuitem",
						"data-stash-action": "create-stash",
						...(disabledTitle !== undefined ? { title: disabledTitle } : {}),
					})
					.disabled(disabled)
					.on("click", handlers.onCreateStash)
					.on(
						"keydown",
						makeMenuItemShortcuts(
							"stash",
							"stash",
							"stash",
							"stash",
							handlers.onNavigate,
						),
						{ preventDefault: true },
					)
					.children("Stash changes"),
			];
		},
		Stash: ({ stashHash, stashSelector, stashMessage }) => {
			const applyBtn = h.button
				.ref(stashContextMenuApplyItemRef)
				.attr("type", "button")
				.class("context-menu-item")
				.attrs({
					role: "menuitem",
					"data-stash-action": "apply-stash",
					...(disabledTitle !== undefined ? { title: disabledTitle } : {}),
				})
				.disabled(gate.busy)
				.on(
					"click",
					handlers.onApplyStash(stashHash, stashSelector, stashMessage),
				)
				.on(
					"keydown",
					makeMenuItemShortcuts(
						"drop",
						"pop",
						"apply",
						"drop",
						handlers.onNavigate,
					),
					{ preventDefault: true },
				)
				.children("Apply stash");

			const popBtn = h.button
				.ref(stashContextMenuPopItemRef)
				.attr("type", "button")
				.class("context-menu-item")
				.attrs({
					role: "menuitem",
					"data-stash-action": "pop-stash",
					...(disabledTitle !== undefined ? { title: disabledTitle } : {}),
				})
				.disabled(gate.busy)
				.on(
					"click",
					handlers.onPopStash(stashHash, stashSelector, stashMessage),
				)
				.on(
					"keydown",
					makeMenuItemShortcuts(
						"apply",
						"drop",
						"apply",
						"drop",
						handlers.onNavigate,
					),
					{ preventDefault: true },
				)
				.children("Pop stash");

			const dropBtn = h.button
				.ref(stashContextMenuDropItemRef)
				.attr("type", "button")
				.class("context-menu-item", "context-menu-item-danger")
				.attrs({
					role: "menuitem",
					"data-stash-action": "drop-stash",
					...(disabledTitle !== undefined ? { title: disabledTitle } : {}),
				})
				.disabled(gate.busy)
				.on(
					"click",
					handlers.onDropStash(stashHash, stashSelector, stashMessage),
				)
				.on(
					"keydown",
					makeMenuItemShortcuts(
						"pop",
						"apply",
						"apply",
						"drop",
						handlers.onNavigate,
					),
					{ preventDefault: true },
				)
				.children("Drop stash\u2026");

			return [
				applyBtn,
				popBtn,
				h.div
					.class("context-menu-separator")
					.attrs({ role: "separator" })
					.children(""),
				dropBtn,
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
			.ref(stashContextMenuRef)
			.class("context-menu")
			.attrs({
				role: "menu",
				tabindex: "-1",
				"aria-label": "Stash actions",
			})
			.style({ left: clampedLeft, top: clampedTop })
			.children(...menuItems),
	);
}
