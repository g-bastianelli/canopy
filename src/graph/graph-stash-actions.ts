import { Command } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { type OperationStateValue, readOperationGate } from "../components";
import type {
	ApplyStashResult,
	CommandError,
	CreateStashResult,
	DropStashResult,
} from "../ipc/bindings";
import {
	focusStashContextMenuCommand,
	StashContextMenuTarget,
	WORKING_COPY_ROW_ID,
} from "../working-copy";
import { selectedRowRef } from "./graph-row-view";
import {
	ApplyStash,
	CreateStash,
	DropStash,
	PopStash,
} from "./graph-stash-commands";
import {
	StashContextMenuOpener,
	stashContextMenuRowOpenerRef,
} from "./graph-stash-state";
import type { GraphViewModel } from "./graph-view-model";
import { transitionRequestedReload } from "./graph-view-transitions";

function assertNeverCreateStashResult(value: never): never {
	throw new Error(`Unexpected create stash result: ${JSON.stringify(value)}`);
}

function assertNeverApplyStashResult(value: never): never {
	throw new Error(`Unexpected apply stash result: ${JSON.stringify(value)}`);
}

function assertNeverDropStashResult(value: never): never {
	throw new Error(`Unexpected drop stash result: ${JSON.stringify(value)}`);
}

function makeStashCommandError(message: string): CommandError {
	return {
		message,
		output: "",
		command: null,
		exitCode: null,
		failureClass: { kind: "Other" },
	};
}

export function openWorkingCopyMenuTransition(
	operations: OperationStateValue,
	repositoryId: string,
	args: {
		readonly changedFileCount: number;
		readonly x: number;
		readonly y: number;
	},
) {
	const target = StashContextMenuTarget.WorkingCopy({
		changedFileCount: args.changedFileCount,
	});
	return {
		patch: {
			contextMenu: null,
			stashContextMenu: { target, x: args.x, y: args.y },
			openOverflowRowId: null,
			hoverOverflowRowId: null,
			suppressedHoverOverflowRowId: null,
			lastStashContextMenuOpener: StashContextMenuOpener.WorkingCopy(),
		},
		cmd: focusStashContextMenuCommand(operations, repositoryId, target),
	};
}

export function openStashMenuTransition(
	operations: OperationStateValue,
	repositoryId: string,
	args: {
		readonly stashRowId: string;
		readonly stashHash: string;
		readonly stashSelector: string | null;
		readonly stashMessage: string;
		readonly x: number;
		readonly y: number;
	},
) {
	const target = StashContextMenuTarget.Stash({
		stashHash: args.stashHash,
		stashSelector: args.stashSelector,
		stashMessage: args.stashMessage,
	});
	return {
		patch: {
			contextMenu: null,
			stashContextMenu: { target, x: args.x, y: args.y },
			openOverflowRowId: null,
			hoverOverflowRowId: null,
			suppressedHoverOverflowRowId: null,
			lastStashContextMenuOpener: StashContextMenuOpener.Stash({
				rowId: args.stashRowId,
			}),
		},
		cmd: focusStashContextMenuCommand(operations, repositoryId, target),
	};
}

export function focusStashContextMenuOpenerCommand(model: GraphViewModel) {
	const opener = model.lastStashContextMenuOpener;
	if (opener === null || model.data === null) {
		return null;
	}
	const openerRowId = StashContextMenuOpener.match(opener, {
		WorkingCopy: () => WORKING_COPY_ROW_ID,
		Stash: ({ rowId }) => rowId,
	});
	if (!model.data.rows.some((row) => row.id === openerRowId)) {
		return null;
	}
	const ref =
		model.selectedRowId === openerRowId
			? selectedRowRef
			: stashContextMenuRowOpenerRef;
	return HtmlCommand.Focus.make({
		ref,
		options: { preventScroll: true },
	}).pipe(Command.asNoop);
}

export function planCreateStash(
	repositoryId: string,
	operations: OperationStateValue,
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return null;
	}
	return CreateStash.make({ repositoryId, message: null });
}

export function planApplyOrPopStash(
	repositoryId: string,
	operations: OperationStateValue,
	args: {
		readonly stashHash: string;
		readonly stashSelector: string | null;
		readonly stashMessage: string;
	},
	mode: "apply" | "pop",
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return null;
	}
	const payload = {
		repositoryId,
		stashHash: args.stashHash,
		stashSelector: args.stashSelector,
		stashMessage: args.stashMessage,
	};
	return mode === "apply" ? ApplyStash.make(payload) : PopStash.make(payload);
}

export function requestDropStashPatch(
	model: GraphViewModel,
	operations: OperationStateValue,
	repositoryId: string,
	args: {
		readonly stashHash: string;
		readonly stashSelector: string | null;
		readonly stashMessage: string;
	},
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return { stashContextMenu: null };
	}
	return {
		stashContextMenu: null,
		stashError: null,
		dropStashDialogRevision: model.dropStashDialogRevision + 1,
		dropStashDialog: {
			stashHash: args.stashHash,
			stashSelector: args.stashSelector,
			stashMessage: args.stashMessage,
		},
	};
}

export function planConfirmedDropStash(
	repositoryId: string,
	operations: OperationStateValue,
	args: {
		readonly stashHash: string;
		readonly stashSelector: string | null;
		readonly stashMessage: string;
	},
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return null;
	}
	return DropStash.make({
		repositoryId,
		stashHash: args.stashHash,
		stashSelector: args.stashSelector,
		stashMessage: args.stashMessage,
	});
}

export function applyCreateStashResult(
	model: GraphViewModel,
	result: CreateStashResult,
) {
	switch (result.kind) {
		case "created":
		case "nothingToStash": {
			const next = transitionRequestedReload(model);
			return {
				model: { ...next.model, stashError: null },
				action: next.action,
			};
		}
		default: {
			return assertNeverCreateStashResult(result);
		}
	}
}

export function applyStashApplyResult(
	model: GraphViewModel,
	actionLabel: string,
	result: ApplyStashResult,
) {
	const next = transitionRequestedReload(model);
	switch (result.kind) {
		case "applied": {
			return {
				model: { ...next.model, stashError: null },
				action: next.action,
			};
		}
		case "refusedDirtyWorkingCopy": {
			return {
				model: {
					...next.model,
					stashError: {
						action: actionLabel,
						error: makeStashCommandError(result.reason),
					},
				},
				action: next.action,
			};
		}
		case "notFound": {
			return {
				model: {
					...next.model,
					stashError: {
						action: actionLabel,
						error: makeStashCommandError(
							`Stash ${result.hash.slice(0, 7)} no longer exists.`,
						),
					},
				},
				action: next.action,
			};
		}
		case "conflicted": {
			return {
				model: {
					...next.model,
					stashError: null,
					abortStashApplyDialog: null,
					openConflictViewOnReload: true,
				},
				action: next.action,
			};
		}
		default: {
			return assertNeverApplyStashResult(result);
		}
	}
}

export function applyDropStashResult(
	model: GraphViewModel,
	result: DropStashResult,
) {
	const next = transitionRequestedReload(model);
	switch (result.kind) {
		case "dropped": {
			return {
				model: { ...next.model, stashError: null },
				action: next.action,
			};
		}
		case "notFound": {
			return {
				model: {
					...next.model,
					stashError: {
						action: "Drop stash",
						error: makeStashCommandError(
							`Stash ${result.hash.slice(0, 7)} no longer exists.`,
						),
					},
				},
				action: next.action,
			};
		}
		default: {
			return assertNeverDropStashResult(result);
		}
	}
}

export function applyStashCommandFailure(
	model: GraphViewModel,
	actionLabel: string,
	error: CommandError,
) {
	const next = transitionRequestedReload(model);
	return {
		model: {
			...next.model,
			stashError: { action: actionLabel, error },
		},
		action: next.action,
	};
}
