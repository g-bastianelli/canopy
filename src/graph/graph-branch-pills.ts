import { View } from "effect/ui";
import { type Html, HtmlKeyboard } from "effect/ui/html";
import type { RemoteBranchMenuEntry } from "../branches";
import { branchContextMenuPillOpenerRef } from "./graph-branch-state";
import { cloudIcon } from "./graph-ref-icons";
import { GraphViewMessage } from "./graph-view-model";
import type { GraphRefLabel } from "./ref-labels";

function assertNeverLabel(value: never): never {
	throw new Error(`Unexpected graph ref label: ${JSON.stringify(value)}`);
}

export function describeLabelTitle(label: GraphRefLabel): string {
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

export function renderPillName<Msg>(h: Html.H<Msg>, name: string) {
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

function makePillShortcuts(openMessage: GraphViewMessage) {
	return HtmlKeyboard.shortcuts([
		{ key: "ContextMenu", message: openMessage },
		{ key: "F10", shift: true, message: openMessage },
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

export function renderBranchPillWithMenu(
	h: Html.H<GraphViewMessage>,
	options: {
		readonly key: string;
		readonly pillClass: "ref-pill-head" | "ref-pill-local";
		readonly refKind: "head" | "local";
		readonly isCurrentHead: boolean;
		readonly labelName: string;
		readonly isLossyName: boolean;
		readonly hasRemote: boolean;
		readonly remoteBranches: ReadonlyArray<RemoteBranchMenuEntry>;
		readonly isMergedPr?: boolean;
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
		.class(
			"ref-pill",
			options.pillClass,
			...(options.isMergedPr === true ? ["ref-pill-merged"] : []),
		)
		.attrs({
			title: options.title,
			"data-ref-kind": options.refKind,
			"data-branch-name": options.labelName,
			...(options.hasRemote ? { "data-has-remote": "true" } : {}),
			...(options.isMergedPr === true ? { "data-pr-merged": "true" } : {}),
			...(commitContext !== null
				? { tabindex: "0", "aria-haspopup": "menu" as const }
				: {}),
		})
		.children(
			options.hasRemote ? cloudIcon(h) : View.text(""),
			renderPillName(h, options.labelName),
		);
	const base = isOpener ? rawBase.ref(branchContextMenuPillOpenerRef) : rawBase;
	const withDblClick =
		!options.isCurrentHead && commitContext !== null
			? base.on(
					"dblclick",
					GraphViewMessage.RequestedCheckoutLocalBranch({
						branchName: options.labelName,
						isLossyName: options.isLossyName,
					}),
				)
			: base;
	if (commitContext === null) {
		return withDblClick;
	}
	const keyboardOpen = GraphViewMessage.OpenedBranchMenu({
		branchName: options.labelName,
		isCurrentHead: options.isCurrentHead,
		isLossyName: options.isLossyName,
		remoteBranches: options.remoteBranches,
		commitHash: commitContext.commitHash,
		commitSubject: commitContext.commitSubject,
		x: 24,
		y: 24,
	});
	return withDblClick
		.on(
			"contextmenu",
			({ x, y }) =>
				GraphViewMessage.OpenedBranchMenu({
					branchName: options.labelName,
					isCurrentHead: options.isCurrentHead,
					isLossyName: options.isLossyName,
					remoteBranches: options.remoteBranches,
					commitHash: commitContext.commitHash,
					commitSubject: commitContext.commitSubject,
					x,
					y,
				}),
			{ preventDefault: true },
		)
		.on("keydown", makePillShortcuts(keyboardOpen), { preventDefault: true });
}

export function renderRemoteBranchPillWithMenu(
	h: Html.H<GraphViewMessage>,
	label: Extract<GraphRefLabel, { readonly kind: "remoteBranch" }>,
	title: string,
	commitContext: {
		readonly commitHash: string;
		readonly commitSubject: string;
	} | null,
	isOpener = false,
): View.Content<GraphViewMessage> {
	const { remote, branch, isLossyName } = label.remoteBranch;
	const canCheckout = !label.hasLocalBranch && !isLossyName;
	const rawBase = h.span
		.key(label.key)
		.class(
			"ref-pill",
			"ref-pill-remote",
			...(!canCheckout ? ["ref-pill-remote-static"] : []),
		)
		.attrs({
			title,
			"data-ref-kind": "remote",
			"data-remote-branch": label.name,
			...(!canCheckout ? { "data-checkout-disabled": "true" } : {}),
			...(commitContext !== null
				? { tabindex: "0", "aria-haspopup": "menu" as const }
				: {}),
		})
		.children(cloudIcon(h), renderPillName(h, label.name));
	const base = isOpener ? rawBase.ref(branchContextMenuPillOpenerRef) : rawBase;
	if (commitContext === null) {
		return base;
	}
	const keyboardOpen = GraphViewMessage.OpenedRemoteBranchMenu({
		remote,
		branch,
		displayName: label.name,
		hasLocalBranch: label.hasLocalBranch,
		isDefault: label.remoteBranch.isDefault,
		isLossyName,
		commitHash: commitContext.commitHash,
		commitSubject: commitContext.commitSubject,
		x: 24,
		y: 24,
	});
	const withDblClick = canCheckout
		? base.on(
				"dblclick",
				GraphViewMessage.RequestedCheckoutRemoteBranch({
					remote,
					branch,
					isLossyName,
					hasLocalBranch: label.hasLocalBranch,
				}),
			)
		: base;
	return withDblClick
		.on(
			"contextmenu",
			({ x, y }) =>
				GraphViewMessage.OpenedRemoteBranchMenu({
					remote,
					branch,
					displayName: label.name,
					hasLocalBranch: label.hasLocalBranch,
					isDefault: label.remoteBranch.isDefault,
					isLossyName,
					commitHash: commitContext.commitHash,
					commitSubject: commitContext.commitSubject,
					x,
					y,
				}),
			{ preventDefault: true },
		)
		.on("keydown", makePillShortcuts(keyboardOpen), { preventDefault: true });
}
