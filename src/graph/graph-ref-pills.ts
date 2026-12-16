import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { RemoteBranchMenuEntry } from "../branches";
import type { OperationGate } from "../components";
import type { PullRequestLookupResult, RemoteBranchRef } from "../ipc/bindings";
import {
	renderWorktreePill,
	renderParadevButton,
	toWorktreeActivation,
	type WorktreeLabel,
} from "../worktrees";
import {
	describeLabelTitle,
	renderBranchPillWithMenu,
	renderPillName,
	renderRemoteBranchPillWithMenu,
} from "./graph-branch-pills";
import {
	resolveBranchBadge,
	wrapBranchPillWithActions,
} from "./graph-pull-request-pills";
import {
	type BranchContextMenuOpener,
	branchContextMenuOverflowOpenerRef,
	matchesLocalBranchOpener,
	matchesRemoteBranchOpener,
} from "./graph-branch-state";
import { detachedHeadIcon, tagIcon } from "./graph-ref-icons";
import { GraphViewMessage } from "./graph-view-model";
import { type GraphRefLabel, splitVisibleRefLabels } from "./ref-labels";

function assertNeverLabel(value: never): never {
	throw new Error(`Unexpected graph ref label: ${JSON.stringify(value)}`);
}

function toRemoteBranchMenuEntries(
	remoteBranches: ReadonlyArray<RemoteBranchRef>,
): ReadonlyArray<RemoteBranchMenuEntry> {
	return remoteBranches.map((rb) => ({
		remote: rb.remote,
		branch: rb.branch,
		displayName: rb.name,
		isDefault: rb.isDefault,
		isLossyName: rb.isLossyName,
	}));
}

function renderRefPill(
	h: Html.H<GraphViewMessage>,
	label: GraphRefLabel,
	commitContext: {
		readonly commitHash: string;
		readonly commitSubject: string;
	} | null,
	isOpener: boolean,
	pullRequestResult: PullRequestLookupResult | null,
	operationGate: OperationGate,
	worktree: WorktreeLabel | undefined,
	paradevAvailable: boolean,
): View.Content<GraphViewMessage> {
	const title = describeLabelTitle(label);
	const badge = resolveBranchBadge(label, commitContext, pullRequestResult);
	const isMergedPr = badge?.state === "merged";
	switch (label.kind) {
		case "headBranch":
		case "localBranch": {
			const pill = renderBranchPillWithMenu(
				h,
				{
					key: label.key,
					isCurrentHead: label.kind === "headBranch",
					worktree,
					labelName: label.name,
					isLossyName: label.isLossyName,
					hasRemote: label.hasRemote,
					remoteBranches: toRemoteBranchMenuEntries(label.remoteBranches),
					isMergedPr,
					title,
				},
				commitContext,
				isOpener,
			);
			return wrapBranchPillWithActions(
				h,
				label,
				pill,
				badge,
				operationGate,
				worktree === undefined
					? undefined
					: renderWorktreeAction(h, worktree, paradevAvailable),
			);
		}
		case "detachedHead": {
			return h.span
				.key(label.key)
				.class("ref-pill", "ref-pill-detached")
				.attrs({ title, "data-ref-kind": "detached-head" })
				.children(detachedHeadIcon(h), renderPillName(h, label.name));
		}
		case "remoteBranch": {
			const pill = renderRemoteBranchPillWithMenu(
				h,
				label,
				title,
				commitContext,
				isOpener,
			);
			return wrapBranchPillWithActions(h, label, pill, badge, operationGate);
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

function matchesBranchLabelOpener(
	opener: BranchContextMenuOpener | null | undefined,
	commitHash: string | undefined,
	label: GraphRefLabel,
): boolean {
	switch (label.kind) {
		case "headBranch":
		case "localBranch": {
			return matchesLocalBranchOpener(
				opener,
				commitHash,
				label.name,
				label.isLossyName,
			);
		}
		case "remoteBranch": {
			return matchesRemoteBranchOpener(
				opener,
				commitHash,
				label.remoteBranch.remote,
				label.remoteBranch.branch,
			);
		}
		case "detachedHead":
		case "tag": {
			return false;
		}
		default: {
			return assertNeverLabel(label);
		}
	}
}

function renderWorktreeAction(
	h: Html.H<GraphViewMessage>,
	worktree: WorktreeLabel,
	paradevAvailable: boolean,
): View.Content<GraphViewMessage> | undefined {
	if (!paradevAvailable || worktree.isMissing || worktree.path === null) {
		return undefined;
	}
	return renderParadevButton(
		h,
		worktree,
		GraphViewMessage.ClickedWorktree({
			worktree: toWorktreeActivation(worktree, "paradev"),
		}),
	);
}

function renderWorktreeLabelPill(
	h: Html.H<GraphViewMessage>,
	worktree: WorktreeLabel,
	paradevAvailable: boolean,
): View.Content<GraphViewMessage> {
	const pill = renderWorktreePill(h, worktree, {
		onActivate: GraphViewMessage.ClickedWorktree({
			worktree: toWorktreeActivation(worktree, "canopy"),
		}),
	});
	const action = renderWorktreeAction(h, worktree, paradevAvailable);
	if (action === undefined) {
		return pill;
	}
	return h.span
		.key(worktree.key)
		.class("ref-branch-group")
		.children(pill, action);
}

function pairWorktrees(
	labels: ReadonlyArray<GraphRefLabel>,
	worktrees: ReadonlyArray<WorktreeLabel>,
) {
	// Several branches can share a commit. Keep each shortcut with its own local branch.
	const paired = new Map<GraphRefLabel, WorktreeLabel>();
	const standalone: WorktreeLabel[] = [];
	for (const worktree of worktrees) {
		const branch = labels.find(
			(label) =>
				label.kind === "localBranch" &&
				!label.isLossyName &&
				label.name === worktree.branch,
		);
		if (
			branch === undefined ||
			paired.has(branch) ||
			worktree.isMissing ||
			worktree.path === null
		) {
			standalone.push(worktree);
		} else {
			paired.set(branch, worktree);
		}
	}
	return { paired, standalone };
}

export function renderRefsCell(
	h: Html.H<GraphViewMessage>,
	labels: ReadonlyArray<GraphRefLabel>,
	worktrees: ReadonlyArray<WorktreeLabel>,
	options: {
		readonly rowId: string;
		readonly paradevAvailable: boolean;
		readonly openUpward: boolean;
		readonly isOverflowOpen: boolean;
		readonly commitContext: {
			readonly commitHash: string;
			readonly commitSubject: string;
		} | null;
		readonly contextMenuOpener?: BranchContextMenuOpener | null;
		readonly pullRequestResult?: PullRequestLookupResult | null;
		readonly operationGate?: OperationGate;
	},
): View.Content<GraphViewMessage> {
	if (labels.length === 0 && worktrees.length === 0) {
		return h.div
			.class("graph-refs-cell")
			.attrs({ role: "gridcell" })
			.children("");
	}
	const pullRequestResult = options.pullRequestResult ?? null;
	const operationGate = options.operationGate ?? {
		busy: false,
		operation: null,
	};
	const { primary, overflow } = splitVisibleRefLabels(labels);
	const { paired, standalone: overflowWorktrees } = pairWorktrees(
		labels,
		worktrees,
	);
	const primaryWorktree =
		primary === null ? overflowWorktrees.shift() : undefined;
	const overflowCount = overflow.length + overflowWorktrees.length;
	const commitHash = options.commitContext?.commitHash;
	const isPrimaryOpener =
		primary !== null &&
		matchesBranchLabelOpener(options.contextMenuOpener, commitHash, primary);
	const isOverflowOpener =
		!isPrimaryOpener &&
		overflow.some((item) =>
			matchesBranchLabelOpener(options.contextMenuOpener, commitHash, item),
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
				? renderRefPill(
						h,
						primary,
						options.commitContext,
						isPrimaryOpener,
						pullRequestResult,
						operationGate,
						paired.get(primary),
						options.paradevAvailable,
					)
				: View.text(""),
			primaryWorktree !== undefined
				? renderWorktreeLabelPill(h, primaryWorktree, options.paradevAvailable)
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
							h.div
								.class("ref-overflow-popover")
								.on("click", () => undefined)
								.children(
									h.div
										.class("ref-overflow-list")
										.attrs({ role: "group", "aria-label": "Additional refs" })
										.children(
											overflow.map((item) =>
												renderRefPill(
													h,
													item,
													options.commitContext,
													false,
													pullRequestResult,
													operationGate,
													paired.get(item),
													options.paradevAvailable,
												),
											),
											overflowWorktrees.map((item) =>
												renderWorktreeLabelPill(
													h,
													item,
													options.paradevAvailable,
												),
											),
										),
								),
						)
				: View.text(""),
		);
}
