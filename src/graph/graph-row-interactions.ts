import type { View } from "effect/ui";
import { type Html, Html as HtmlFactory, HtmlKeyboard } from "effect/ui/html";
import type { GraphCommit, StashEntry } from "../ipc/bindings";
import { WORKING_COPY_ROW_ID } from "../working-copy";
import { BranchContextMenuOpener } from "./graph-branch-state";
import { stashIcon } from "./graph-ref-icons";
import {
	StashContextMenuOpener,
	stashContextMenuRowOpenerRef,
} from "./graph-stash-state";
import { GraphViewMessage } from "./graph-view-model";
import type { GraphLayoutRow } from "./lane-layout";

export const branchContextMenuRowOpenerRef = HtmlFactory.ref(
	"BranchContextMenuRowOpener",
	"div",
);

export type RowContextMenuTarget =
	| {
			readonly kind: "commit";
			readonly commitHash: string;
			readonly commitSubject: string;
	  }
	| {
			readonly kind: "workingCopy";
			readonly changedFileCount: number;
	  }
	| {
			readonly kind: "stash";
			readonly stashRowId: string;
			readonly stashHash: string;
			readonly stashSelector: string | null;
			readonly stashMessage: string;
	  };

function assertNeverRowNode(value: never): never {
	throw new Error(`Unexpected graph row node: ${JSON.stringify(value)}`);
}

function assertNeverMenuTarget(value: never): never {
	throw new Error(`Unexpected row menu target: ${JSON.stringify(value)}`);
}

export function resolveRowContextMenuTarget(
	row: GraphLayoutRow<GraphCommit>,
	stashEntry?: StashEntry,
): RowContextMenuTarget {
	switch (row.node.kind) {
		case "commit": {
			return {
				kind: "commit",
				commitHash: row.node.commit.hash,
				commitSubject: row.node.commit.subject,
			};
		}
		case "workingCopy": {
			return {
				kind: "workingCopy",
				changedFileCount: row.node.changedFileCount,
			};
		}
		case "stash": {
			return {
				kind: "stash",
				stashRowId: row.id,
				stashHash: stashEntry?.hash ?? row.node.stash.id,
				stashSelector: stashEntry?.selector ?? null,
				stashMessage: stashEntry?.message ?? row.node.stash.message,
			};
		}
		default: {
			return assertNeverRowNode(row.node);
		}
	}
}

export function buildRowContextMenuMessage(
	target: RowContextMenuTarget,
	x: number,
	y: number,
): GraphViewMessage {
	switch (target.kind) {
		case "commit": {
			return GraphViewMessage.OpenedCommitMenu({
				commitHash: target.commitHash,
				commitSubject: target.commitSubject,
				x,
				y,
			});
		}
		case "workingCopy": {
			return GraphViewMessage.OpenedWorkingCopyMenu({
				changedFileCount: target.changedFileCount,
				x,
				y,
			});
		}
		case "stash": {
			return GraphViewMessage.OpenedStashMenu({
				stashRowId: target.stashRowId,
				stashHash: target.stashHash,
				stashSelector: target.stashSelector,
				stashMessage: target.stashMessage,
				x,
				y,
			});
		}
		default: {
			return assertNeverMenuTarget(target);
		}
	}
}

export function makeRowShortcuts(rowId: string, target: RowContextMenuTarget) {
	const openMenu = buildRowContextMenuMessage(target, 24, 24);
	return HtmlKeyboard.shortcuts([
		{
			key: "ArrowUp",
			message: GraphViewMessage.PressedRowNav({ direction: "prev" }),
		},
		{
			key: "ArrowDown",
			message: GraphViewMessage.PressedRowNav({ direction: "next" }),
		},
		{
			key: "Home",
			message: GraphViewMessage.PressedRowNav({ direction: "first" }),
		},
		{
			key: "End",
			message: GraphViewMessage.PressedRowNav({ direction: "last" }),
		},
		{
			key: "Enter",
			message: GraphViewMessage.ClickedRow({ rowId }),
		},
		{
			key: " ",
			message: GraphViewMessage.ClickedRow({ rowId }),
		},
		{
			key: "ContextMenu",
			message: openMenu,
		},
		{
			key: "F10",
			shift: true,
			message: openMenu,
		},
	]);
}

export function matchesCommitOpener(
	opener: BranchContextMenuOpener | null,
	commitHash: string | undefined,
): boolean {
	if (opener === null || commitHash === undefined) {
		return false;
	}
	return BranchContextMenuOpener.match(opener, {
		Commit: (target) => target.commitHash === commitHash,
		LocalBranch: () => false,
		RemoteBranch: () => false,
	});
}

export function matchesStashOpener(
	opener: StashContextMenuOpener | null,
	rowId: string,
): boolean {
	if (opener === null) {
		return false;
	}
	return StashContextMenuOpener.match(opener, {
		WorkingCopy: () => rowId === WORKING_COPY_ROW_ID,
		Stash: ({ rowId: openerRowId }) => rowId === openerRowId,
	});
}

export function renderStashRefsCell(
	h: Html.H<GraphViewMessage>,
	stashMessage: string,
): View.Content<GraphViewMessage> {
	return h.div
		.class("graph-refs-cell")
		.attrs({ role: "gridcell" })
		.children(
			h.span
				.class("ref-pill", "ref-pill-stash")
				.attrs({
					title: `Stash: ${stashMessage}`,
					"data-ref-kind": "stash",
				})
				.children(
					stashIcon(h),
					h.span.class("ref-pill-text").children("Stash"),
				),
		);
}

export { stashContextMenuRowOpenerRef };
