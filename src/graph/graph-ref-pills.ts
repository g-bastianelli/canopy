import { View } from "effect/ui";
import { type Html, HtmlKeyboard } from "effect/ui/html";
import {
	renderWorktreePill,
	toWorktreeActivation,
	type WorktreeLabel,
} from "../worktrees";
import {
	type BranchContextMenuOpener,
	branchContextMenuOverflowOpenerRef,
	branchContextMenuPillOpenerRef,
	matchesLocalBranchOpener,
} from "./graph-branch-state";
import { cloudIcon, detachedHeadIcon, tagIcon } from "./graph-ref-icons";
import { GraphViewMessage } from "./graph-view-model";
import { type GraphRefLabel, splitVisibleRefLabels } from "./ref-labels";

function assertNeverLabel(value: never): never {
	throw new Error(`Unexpected graph ref label: ${JSON.stringify(value)}`);
}

function describeLabelTitle(label: GraphRefLabel): string {
	switch (label.kind) {
		case "headBranch": {
			if (!label.hasRemote) {
				return `Current branch: ${label.name}`;
			}
			const remotes = label.remoteBranches.map((r) => r.name).join(", ");
			return `Current branch: ${label.name} (also on ${remotes})`;
		}
		case "detachedHead": {
			return `Detached HEAD at ${label.commit.slice(0, 7)}`;
		}
		case "localBranch": {
			if (!label.hasRemote) {
				return `Local branch: ${label.name}`;
			}
			const remotes = label.remoteBranches.map((r) => r.name).join(", ");
			return `Local branch: ${label.name} (also on ${remotes})`;
		}
		case "remoteBranch": {
			return `Remote branch: ${label.name}`;
		}
		case "tag": {
			return `Tag: ${label.name}`;
		}
		default: {
			return assertNeverLabel(label);
		}
	}
}

function renderPillName<Msg>(h: Html.H<Msg>, name: string) {
	const slashIndex = name.lastIndexOf("/");
	if (slashIndex <= 0 || slashIndex >= name.length - 1) {
		return h.span.class("ref-pill-text").children(name);
	}
	return h.span
		.class("ref-pill-text")
		.children(
			h.span.class("ref-pill-prefix").children(name.slice(0, slashIndex)),
			h.span.class("ref-pill-leaf").children(name.slice(slashIndex)),
		);
}

function makeBranchMenuShortcuts(
	branchName: string,
	isLossyName: boolean,
	commitContext: {
		readonly commitHash: string;
		readonly commitSubject: string;
	},
) {
	const opened = GraphViewMessage.OpenedBranchMenu({
		branchName,
		isLossyName,
		commitHash: commitContext.commitHash,
		commitSubject: commitContext.commitSubject,
		x: 24,
		y: 24,
	});
	return HtmlKeyboard.shortcuts([
		{ key: "ContextMenu", message: opened },
		{ key: "F10", shift: true, message: opened },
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
	]);
}

function renderBranchPillWithMenu(
	h: Html.H<GraphViewMessage>,
	options: {
		readonly key: string;
		readonly pillClass: "ref-pill-head" | "ref-pill-local";
		readonly refKind: "head" | "local";
		readonly labelName: string;
		readonly isLossyName: boolean;
		readonly hasRemote: boolean;
		readonly title: string;
	},
	commitContext: {
		readonly commitHash: string;
		readonly commitSubject: string;
	} | null,
	isOpener = false,
): View.Content<GraphViewMessage> {
	const rawBase = h.span
		.key(options.key)
		.class("ref-pill", options.pillClass)
		.attrs({
			title: options.title,
			"data-ref-kind": options.refKind,
			"data-branch-name": options.labelName,
			...(options.hasRemote ? { "data-has-remote": "true" } : {}),
			...(commitContext !== null
				? { tabindex: "0", "aria-haspopup": "menu" as const }
				: {}),
		})
		.children(
			options.hasRemote ? cloudIcon(h) : View.text(""),
			renderPillName(h, options.labelName),
		);
	const base = isOpener ? rawBase.ref(branchContextMenuPillOpenerRef) : rawBase;
	if (commitContext === null) {
		return base;
	}
	return base
		.on(
			"contextmenu",
			({ x, y }) =>
				GraphViewMessage.OpenedBranchMenu({
					branchName: options.labelName,
					isLossyName: options.isLossyName,
					commitHash: commitContext.commitHash,
					commitSubject: commitContext.commitSubject,
					x,
					y,
				}),
			{ preventDefault: true },
		)
		.on(
			"keydown",
			makeBranchMenuShortcuts(
				options.labelName,
				options.isLossyName,
				commitContext,
			),
			{ preventDefault: true },
		);
}

function renderRefPill(
	h: Html.H<GraphViewMessage>,
	label: GraphRefLabel,
	commitContext: {
		readonly commitHash: string;
		readonly commitSubject: string;
	} | null,
	isOpener = false,
): View.Content<GraphViewMessage> {
	const title = describeLabelTitle(label);
	switch (label.kind) {
		case "headBranch": {
			return renderBranchPillWithMenu(
				h,
				{
					key: label.key,
					pillClass: "ref-pill-head",
					refKind: "head",
					labelName: label.name,
					isLossyName: label.isLossyName,
					hasRemote: label.hasRemote,
					title,
				},
				commitContext,
				isOpener,
			);
		}
		case "detachedHead": {
			return h.span
				.key(label.key)
				.class("ref-pill", "ref-pill-detached")
				.attrs({ title, "data-ref-kind": "detached-head" })
				.children(detachedHeadIcon(h), renderPillName(h, label.name));
		}
		case "localBranch": {
			return renderBranchPillWithMenu(
				h,
				{
					key: label.key,
					pillClass: "ref-pill-local",
					refKind: "local",
					labelName: label.name,
					isLossyName: label.isLossyName,
					hasRemote: label.hasRemote,
					title,
				},
				commitContext,
				isOpener,
			);
		}
		case "remoteBranch": {
			return h.span
				.key(label.key)
				.class("ref-pill", "ref-pill-remote")
				.attrs({ title, "data-ref-kind": "remote" })
				.children(cloudIcon(h), renderPillName(h, label.name));
		}
		case "tag": {
			return h.span
				.key(label.key)
				.class("ref-pill", "ref-pill-tag")
				.attrs({ title, "data-ref-kind": "tag" })
				.children(tagIcon(h), renderPillName(h, label.name));
		}
		default: {
			return assertNeverLabel(label);
		}
	}
}

function renderWorktreeLabelPill(
	h: Html.H<GraphViewMessage>,
	worktree: WorktreeLabel,
): View.Content<GraphViewMessage> {
	return renderWorktreePill(h, worktree, {
		onActivate: GraphViewMessage.ClickedWorktree({
			worktree: toWorktreeActivation(worktree),
		}),
	});
}

export function renderRefsCell(
	h: Html.H<GraphViewMessage>,
	labels: ReadonlyArray<GraphRefLabel>,
	worktrees: ReadonlyArray<WorktreeLabel>,
	options: {
		readonly rowId: string;
		readonly openUpward: boolean;
		readonly isOverflowOpen: boolean;
		readonly commitContext: {
			readonly commitHash: string;
			readonly commitSubject: string;
		} | null;
		readonly contextMenuOpener?: BranchContextMenuOpener | null;
	},
): View.Content<GraphViewMessage> {
	if (labels.length === 0 && worktrees.length === 0) {
		return h.div
			.class("graph-refs-cell")
			.attrs({ role: "gridcell" })
			.children("");
	}
	const { primary, overflow } = splitVisibleRefLabels(labels);
	const [primaryWorktree, ...overflowWorktrees] = worktrees;
	const overflowCount = overflow.length + overflowWorktrees.length;
	const commitHash = options.commitContext?.commitHash;
	const isPrimaryOpener =
		primary !== null &&
		(primary.kind === "headBranch" || primary.kind === "localBranch") &&
		matchesLocalBranchOpener(
			options.contextMenuOpener,
			commitHash,
			primary.name,
			primary.isLossyName,
		);
	const isOverflowOpener =
		!isPrimaryOpener &&
		overflow.some(
			(item) =>
				(item.kind === "headBranch" || item.kind === "localBranch") &&
				matchesLocalBranchOpener(
					options.contextMenuOpener,
					commitHash,
					item.name,
					item.isLossyName,
				),
		);
	const baseMoreButton = h.button
		.attr("type", "button")
		.class("ref-pill", "ref-pill-more")
		.attrs({
			"aria-label": `${overflowCount} more refs`,
			"aria-expanded": `${options.isOverflowOpen}`,
		})
		.on("click", GraphViewMessage.ToggledOverflow({ rowId: options.rowId }))
		.on("keydown", () => undefined)
		.children(`+${overflowCount}`);
	return h.div
		.class("graph-refs-cell")
		.attrs({ role: "gridcell" })
		.children(
			primary !== null
				? renderRefPill(h, primary, options.commitContext, isPrimaryOpener)
				: View.text(""),
			primaryWorktree !== undefined
				? renderWorktreeLabelPill(h, primaryWorktree)
				: View.text(""),
			overflowCount > 0
				? h.span
						.class(
							"ref-overflow",
							...(options.openUpward ? ["ref-overflow-up"] : []),
							...(options.isOverflowOpen ? ["ref-overflow-open"] : []),
						)
						.on(
							"pointerenter",
							GraphViewMessage.EnteredOverflow({ rowId: options.rowId }),
						)
						.on(
							"pointerleave",
							GraphViewMessage.LeftOverflow({ rowId: options.rowId }),
						)
						.children(
							isOverflowOpener
								? baseMoreButton.ref(branchContextMenuOverflowOpenerRef)
								: baseMoreButton,
							h.div.class("ref-overflow-popover").children(
								h.div
									.class("ref-overflow-list")
									.attrs({ role: "group", "aria-label": "Additional refs" })
									.children(
										overflow.map((item) =>
											renderRefPill(h, item, options.commitContext),
										),
										overflowWorktrees.map((item) =>
											renderWorktreeLabelPill(h, item),
										),
									),
							),
						)
				: View.text(""),
		);
}
