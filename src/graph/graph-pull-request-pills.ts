import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { OperationGate } from "../components";
import type {
	BranchPullRequestBadge,
	PullRequestLookupResult,
} from "../ipc/bindings";
import {
	type BranchLabelRefInput,
	renderMergedBranchCleanupButton,
	renderPullRequestBadge,
	resolveBadgeForBranchLabel,
} from "../pull-requests";
import { GraphViewMessage } from "./graph-view-model";
import type { GraphRefLabel } from "./ref-labels";

function assertNeverBranchLabel(value: never): never {
	throw new Error(`Unexpected branch ref label: ${JSON.stringify(value)}`);
}

function formatBusyCleanupReason(gate: OperationGate): string | undefined {
	if (!gate.busy) {
		return undefined;
	}
	const operation =
		gate.operation !== null && gate.operation.trim().length > 0
			? gate.operation
			: "a git operation";
	return `Unavailable while ${operation} is running`;
}

function toBranchLabelRefInput(
	label: Extract<
		GraphRefLabel,
		{ readonly kind: "headBranch" | "localBranch" | "remoteBranch" }
	>,
): BranchLabelRefInput {
	switch (label.kind) {
		case "headBranch": {
			return {
				kind: "headBranch",
				name: label.name,
				isLossyName: label.isLossyName,
				localBranchRefName: label.localBranch?.refName ?? null,
				remoteRefNames: label.remoteBranches.map((r) => r.refName),
			};
		}
		case "localBranch": {
			return {
				kind: "localBranch",
				name: label.name,
				isLossyName: label.isLossyName,
				localBranchRefName: label.localBranch.refName,
				remoteRefNames: label.remoteBranches.map((r) => r.refName),
			};
		}
		case "remoteBranch": {
			return {
				kind: "remoteBranch",
				name: label.name,
				isLossyName: label.remoteBranch.isLossyName,
				localBranchRefName: null,
				remoteRefNames: [label.remoteBranch.refName],
			};
		}
		default: {
			return assertNeverBranchLabel(label);
		}
	}
}

export function resolveBranchBadge(
	label: GraphRefLabel,
	commitContext: { readonly commitHash: string } | null,
	pullRequestResult: PullRequestLookupResult | null,
): BranchPullRequestBadge | null {
	if (commitContext === null) {
		return null;
	}
	if (
		label.kind !== "headBranch" &&
		label.kind !== "localBranch" &&
		label.kind !== "remoteBranch"
	) {
		return null;
	}
	return resolveBadgeForBranchLabel(
		pullRequestResult,
		toBranchLabelRefInput(label),
		commitContext.commitHash,
	);
}

export function wrapBranchPillWithActions(
	h: Html.H<GraphViewMessage>,
	label: GraphRefLabel,
	pill: View.Content<GraphViewMessage>,
	badge: BranchPullRequestBadge | null,
	operationGate: OperationGate,
	worktreeAction?: View.Content<GraphViewMessage>,
): View.Content<GraphViewMessage> {
	if (badge === null && worktreeAction === undefined) {
		return pill;
	}
	const prBadge =
		badge === null
			? View.text("")
			: renderPullRequestBadge(h, badge, {
					onOpenUrl: GraphViewMessage.ClickedPullRequestBadge({
						url: badge.url,
					}),
				});
	const showCleanup =
		badge?.canOfferCleanup === true &&
		(label.kind === "headBranch" || label.kind === "localBranch") &&
		!label.isLossyName;
	const cleanupBtn = showCleanup
		? renderMergedBranchCleanupButton(h, {
				branchName: label.name,
				busy: operationGate.busy,
				busyReason: formatBusyCleanupReason(operationGate),
				onDeleteBranch: GraphViewMessage.RequestedDeleteBranch({
					branchName: label.name,
					isLossyName: label.isLossyName,
				}),
			})
		: View.text("");
	return h.span
		.key(`ref-group:${label.key}`)
		.class("ref-branch-group")
		.children(pill, prBadge, cleanupBtn, worktreeAction ?? View.text(""));
}
