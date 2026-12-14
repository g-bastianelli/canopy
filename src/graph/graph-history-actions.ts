import { Command } from "effect/ui";
import { type OperationStateValue, readOperationGate } from "../components";
import {
	CherryPickCommit,
	InspectInteractiveRebase,
	InspectRebase,
	MergeBranch,
	RebaseCurrentBranch,
	rebaseNeedsConfirmation,
	StartInteractiveRebase,
} from "../history";
import type {
	CommandError,
	InteractiveRebaseEntry,
	InteractiveRebasePlan,
	OperationActionResult,
	RebasePlan,
} from "../ipc/bindings";
import { GraphViewMessage, type GraphViewModel } from "./graph-view-model";

const CLEARED_FEEDBACK = {
	contextMenu: null,
	operationError: null,
	operationNotice: null,
} as const;

function matchOperationResult(actionLabel: string) {
	return Command.match({
		onSuccess: (result: OperationActionResult) =>
			GraphViewMessage.SucceededOperationAction({ result }),
		onFailure: (error: CommandError) =>
			GraphViewMessage.FailedOperationAction({ actionLabel, error }),
	});
}

function rebaseCommand(
	repositoryId: string,
	args: {
		readonly ontoRef: string;
		readonly onto: string;
		readonly expectedBranchRef: string;
		readonly expectedHeadOid: string;
		readonly expectedOntoOid: string;
		readonly expectedUpstreamCommitCount: number;
	},
) {
	return RebaseCurrentBranch.make({
		repositoryId,
		ontoRef: args.ontoRef,
		expectedBranchRef: args.expectedBranchRef,
		expectedHeadOid: args.expectedHeadOid,
		expectedOntoOid: args.expectedOntoOid,
		expectedUpstreamCommitCount: args.expectedUpstreamCommitCount,
	}).pipe(matchOperationResult(`Rebase onto ${args.onto}`));
}

export function planMerge(
	repositoryId: string,
	operations: OperationStateValue,
	args: {
		readonly branchRef: string;
		readonly displayName: string;
		readonly commitHash: string;
		readonly expectedHeadRef: string;
		readonly expectedHeadOid: string;
	},
) {
	if (
		readOperationGate(operations, repositoryId).busy ||
		args.expectedHeadRef.length === 0 ||
		args.expectedHeadOid.length === 0
	) {
		return { patch: { contextMenu: null }, cmd: null };
	}
	return {
		patch: CLEARED_FEEDBACK,
		cmd: MergeBranch.make({
			repositoryId,
			branchRef: args.branchRef,
			expectedOid: args.commitHash,
			expectedHeadRef: args.expectedHeadRef,
			expectedHeadOid: args.expectedHeadOid,
		}).pipe(matchOperationResult(`Merge ${args.displayName}`)),
	};
}

export function planInspectRebase(
	repositoryId: string,
	operations: OperationStateValue,
	args: {
		readonly branchRef: string;
		readonly displayName: string;
		readonly commitHash: string;
		readonly expectedHeadRef: string;
		readonly expectedHeadOid: string;
	},
) {
	if (
		readOperationGate(operations, repositoryId).busy ||
		args.expectedHeadRef.length === 0 ||
		args.expectedHeadOid.length === 0
	) {
		return { patch: { contextMenu: null }, cmd: null };
	}
	return {
		patch: CLEARED_FEEDBACK,
		cmd: InspectRebase.make({
			repositoryId,
			ontoRef: args.branchRef,
			expectedOntoOid: args.commitHash,
			expectedHeadRef: args.expectedHeadRef,
			expectedHeadOid: args.expectedHeadOid,
		}).pipe(
			Command.match({
				onSuccess: (plan: RebasePlan) =>
					GraphViewMessage.SucceededInspectRebase({ plan }),
				onFailure: (error: CommandError) =>
					GraphViewMessage.FailedInspectRebase({
						actionLabel: `Rebase onto ${args.displayName}`,
						error,
					}),
			}),
		),
	};
}

/** Starts a rebase that needs no warning at once; otherwise asks first (AC-091, AC-061). */
export function planInspectedRebase(
	model: GraphViewModel,
	repositoryId: string,
	operations: OperationStateValue,
	plan: RebasePlan,
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return { patch: {}, cmd: null };
	}
	if (rebaseNeedsConfirmation(plan)) {
		return {
			patch: {
				rebaseDialog: plan,
				rebaseDialogRevision: model.rebaseDialogRevision + 1,
			},
			cmd: null,
		};
	}
	return {
		patch: {},
		cmd: rebaseCommand(repositoryId, {
			ontoRef: plan.ontoRef,
			onto: plan.onto,
			expectedBranchRef: plan.branchRef,
			expectedHeadOid: plan.headOid,
			expectedOntoOid: plan.ontoOid,
			expectedUpstreamCommitCount: plan.upstreamCommitCount,
		}),
	};
}

export function planConfirmedRebase(
	repositoryId: string,
	operations: OperationStateValue,
	args: {
		readonly ontoRef: string;
		readonly onto: string;
		readonly expectedBranchRef: string;
		readonly expectedHeadOid: string;
		readonly expectedOntoOid: string;
		readonly expectedUpstreamCommitCount: number;
	},
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return null;
	}
	return rebaseCommand(repositoryId, args);
}

export function planInspectInteractiveRebase(
	model: GraphViewModel,
	repositoryId: string,
	operations: OperationStateValue,
	args: {
		readonly baseCommit: string;
		readonly baseLabel: string;
		readonly expectedHeadRef: string;
		readonly expectedHeadOid: string;
	},
) {
	if (
		readOperationGate(operations, repositoryId).busy ||
		args.expectedHeadRef.length === 0 ||
		args.expectedHeadOid.length === 0
	) {
		return { patch: { contextMenu: null }, cmd: null };
	}
	const generation = model.interactiveRebaseInspectGeneration + 1;
	return {
		patch: {
			...CLEARED_FEEDBACK,
			interactiveRebaseInspectGeneration: generation,
		},
		cmd: InspectInteractiveRebase.make({
			repositoryId,
			baseCommit: args.baseCommit,
			expectedHeadRef: args.expectedHeadRef,
			expectedHeadOid: args.expectedHeadOid,
		}).pipe(
			Command.match({
				onSuccess: (plan: InteractiveRebasePlan) =>
					GraphViewMessage.SucceededInspectInteractiveRebase({
						plan,
						generation,
					}),
				onFailure: (error: CommandError) =>
					GraphViewMessage.FailedInspectInteractiveRebase({
						actionLabel: `Interactive rebase from ${args.baseLabel}`,
						error,
						generation,
					}),
			}),
		),
	};
}

export function planConfirmedInteractiveRebase(
	repositoryId: string,
	operations: OperationStateValue,
	args: {
		readonly baseOid: string;
		readonly expectedBranchRef: string;
		readonly expectedHeadOid: string;
		readonly expectedUpstreamCommitCount: number;
		readonly entries: ReadonlyArray<InteractiveRebaseEntry>;
	},
) {
	if (readOperationGate(operations, repositoryId).busy) {
		return null;
	}
	return StartInteractiveRebase.make({
		repositoryId,
		baseOid: args.baseOid,
		expectedBranchRef: args.expectedBranchRef,
		expectedHeadOid: args.expectedHeadOid,
		expectedUpstreamCommitCount: args.expectedUpstreamCommitCount,
		entries: args.entries,
	}).pipe(
		Command.match({
			onSuccess: (result: OperationActionResult) =>
				GraphViewMessage.SucceededStartInteractiveRebase({ result }),
			onFailure: (error: CommandError) =>
				GraphViewMessage.FailedStartInteractiveRebase({ error }),
		}),
	);
}

export function planCherryPick(
	repositoryId: string,
	operations: OperationStateValue,
	args: {
		readonly commitHash: string;
		readonly expectedHeadRef: string | null;
		readonly expectedHeadOid: string;
	},
) {
	if (
		readOperationGate(operations, repositoryId).busy ||
		args.expectedHeadOid.length === 0
	) {
		return { patch: { contextMenu: null }, cmd: null };
	}
	return {
		patch: CLEARED_FEEDBACK,
		cmd: CherryPickCommit.make({
			repositoryId,
			commit: args.commitHash,
			expectedHeadRef: args.expectedHeadRef,
			expectedHeadOid: args.expectedHeadOid,
		}).pipe(matchOperationResult(`Cherry-pick ${args.commitHash.slice(0, 7)}`)),
	};
}
