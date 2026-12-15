import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/ui";
import type { CommandError, WorkingCopyStatus } from "../ipc/bindings";
import { HtmlCommand } from "effect/ui/html";
import {
	type OperationStateValue,
	readCompletedOperationRevision,
} from "../components";
import { EMPTY_WORKING_COPY_STATUS, WorkingCopyIpc } from "../working-copy";
import {
	BranchContextMenuOpener,
	branchContextMenuOverflowOpenerRef,
	branchContextMenuPillOpenerRef,
} from "./graph-branch-state";
import { GraphIpc } from "./graph-ipc";
import { ReloadGraphPages } from "./graph-reload-command";
import { branchContextMenuRowOpenerRef } from "./graph-row-interactions";
import { selectedRowRef } from "./graph-row-view";
import {
	GraphViewMessage,
	type GraphViewModel,
	type GraphViewUpdateCtx,
} from "./graph-view-model";
import type {
	GraphTransitionAction,
	GraphTransitionPlan,
} from "./graph-view-transitions";
import { splitVisibleRefLabels } from "./ref-labels";

interface WorkingCopyFetchOutcome {
	readonly status: WorkingCopyStatus;
	readonly error: CommandError | null;
}

export class LoadGraphSnapshot extends Command.Service<LoadGraphSnapshot>()(
	"graph/LoadGraphSnapshot",
	{
		args: {
			repositoryId: Schema.String,
			generation: Schema.Finite,
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* GraphIpc;
			const workingCopyIpc = yield* WorkingCopyIpc;
			return (args: {
				readonly repositoryId: string;
				readonly generation: number;
			}) => {
				const fetchWorkingCopy = workingCopyIpc
					.getWorkingCopyStatus(args.repositoryId)
					.pipe(
						Effect.match({
							onSuccess: (status): WorkingCopyFetchOutcome => ({
								status,
								error: null,
							}),
							onFailure: (error): WorkingCopyFetchOutcome => ({
								status: EMPTY_WORKING_COPY_STATUS,
								error,
							}),
						}),
					);
				return Effect.all(
					{
						snapshot: ipc.getGraphSnapshot(args.repositoryId),
						workingCopyOutcome: fetchWorkingCopy,
					},
					{ concurrency: "unbounded" },
				).pipe(
					Effect.match({
						onSuccess: ({ snapshot, workingCopyOutcome }) =>
							GraphViewMessage.SucceededLoadSnapshot({
								snapshot,
								workingCopy: workingCopyOutcome.status,
								workingCopyError: workingCopyOutcome.error,
								generation: args.generation,
							}),
						onFailure: (error) =>
							GraphViewMessage.FailedLoadSnapshot({
								error,
								generation: args.generation,
							}),
					}),
				);
			};
		}),
	);
}

export class LoadNextHistoryPage extends Command.Service<LoadNextHistoryPage>()(
	"graph/LoadNextHistoryPage",
	{
		args: {
			repositoryId: Schema.String,
			offset: Schema.Finite,
			generation: Schema.Finite,
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* GraphIpc;
			return (args: {
				readonly repositoryId: string;
				readonly offset: number;
				readonly generation: number;
			}) =>
				ipc.getGraphHistoryPage(args.repositoryId, args.offset).pipe(
					Effect.match({
						onSuccess: (page) =>
							GraphViewMessage.SucceededLoadNextPage({
								page,
								generation: args.generation,
							}),
						onFailure: (error) =>
							GraphViewMessage.FailedLoadNextPage({
								error,
								generation: args.generation,
							}),
					}),
				);
		}),
	);
}

function assertNeverAction(value: never): never {
	throw new Error(
		`Unexpected graph transition action: ${JSON.stringify(value)}`,
	);
}

function buildActionCommand(
	repositoryId: string,
	action: GraphTransitionAction | null,
) {
	if (action === null) {
		return null;
	}
	switch (action.kind) {
		case "loadSnapshot": {
			return LoadGraphSnapshot.make({
				repositoryId,
				generation: action.generation,
			});
		}
		case "reloadPages": {
			return ReloadGraphPages.make({
				repositoryId,
				pageCount: action.pageCount,
				generation: action.generation,
			});
		}
		case "loadNextPage": {
			return LoadNextHistoryPage.make({
				repositoryId,
				offset: action.offset,
				generation: action.generation,
			});
		}
		default: {
			return assertNeverAction(action);
		}
	}
}

export function focusSelectedRowCmd() {
	return HtmlCommand.Focus.make({
		ref: selectedRowRef,
		options: { preventScroll: true },
	}).pipe(Command.asNoop);
}

function resolveSelectionTransition(
	repositoryId: string,
	plan: GraphTransitionPlan,
) {
	const cmd = buildActionCommand(repositoryId, plan.action);
	if (plan.focusSelectedRow !== true) {
		return cmd !== null ? { model: plan.model, cmds: [cmd] as const } : null;
	}
	const focusCmd = focusSelectedRowCmd();
	return {
		model: plan.model,
		cmds: cmd !== null ? ([cmd, focusCmd] as const) : ([focusCmd] as const),
	};
}

export function applyGraphPlan(
	ctx: GraphViewUpdateCtx,
	plan: GraphTransitionPlan,
) {
	const cmd = buildActionCommand(ctx.props.repositoryId, plan.action);
	return cmd !== null ? ctx.set(plan.model).run(cmd) : plan.model;
}

export function applySelectionPlan(
	ctx: GraphViewUpdateCtx,
	plan: GraphTransitionPlan,
) {
	const next = resolveSelectionTransition(ctx.props.repositoryId, plan);
	return next !== null ? ctx.set(next.model).run(...next.cmds) : plan.model;
}

export function withCompletedOperationRevision(
	plan: GraphTransitionPlan,
	operations: OperationStateValue,
	repositoryId: string,
): GraphTransitionPlan {
	const completed = readCompletedOperationRevision(operations, repositoryId);
	return completed > plan.model.lastSeenCompletedOperationRevision
		? {
				...plan,
				model: {
					...plan.model,
					lastSeenCompletedOperationRevision: completed,
				},
			}
		: plan;
}

export function focusContextMenuOpenerCommand(model: GraphViewModel) {
	const opener = model.lastContextMenuOpener;
	if (opener === null) {
		return null;
	}
	return BranchContextMenuOpener.match(opener, {
		Commit: ({ commitHash }) => {
			if (model.data === null || !model.data.commitHashes.has(commitHash)) {
				return null;
			}
			const ref =
				model.selectedCommitHash === commitHash
					? selectedRowRef
					: branchContextMenuRowOpenerRef;
			return HtmlCommand.Focus.make({
				ref,
				options: { preventScroll: true },
			}).pipe(Command.asNoop);
		},
		LocalBranch: ({ branchName, isLossyName, commitHash }) => {
			const labels = model.data?.refLabelsByCommit.get(commitHash);
			if (labels === undefined) {
				return null;
			}
			const { primary, overflow } = splitVisibleRefLabels(labels);
			if (
				primary !== null &&
				(primary.kind === "headBranch" || primary.kind === "localBranch") &&
				primary.name === branchName &&
				primary.isLossyName === isLossyName
			) {
				return HtmlCommand.Focus.make({
					ref: branchContextMenuPillOpenerRef,
					options: { preventScroll: true },
				}).pipe(Command.asNoop);
			}
			const inOverflow = overflow.some(
				(item) =>
					(item.kind === "headBranch" || item.kind === "localBranch") &&
					item.name === branchName &&
					item.isLossyName === isLossyName,
			);
			if (inOverflow) {
				return HtmlCommand.Focus.make({
					ref: branchContextMenuOverflowOpenerRef,
					options: { preventScroll: true },
				}).pipe(Command.asNoop);
			}
			return null;
		},
		RemoteBranch: ({ remote, branch, commitHash }) => {
			const labels = model.data?.refLabelsByCommit.get(commitHash);
			if (labels === undefined) {
				return null;
			}
			const { primary, overflow } = splitVisibleRefLabels(labels);
			if (
				primary !== null &&
				primary.kind === "remoteBranch" &&
				primary.remoteBranch.remote === remote &&
				primary.remoteBranch.branch === branch
			) {
				return HtmlCommand.Focus.make({
					ref: branchContextMenuPillOpenerRef,
					options: { preventScroll: true },
				}).pipe(Command.asNoop);
			}
			const inOverflow = overflow.some(
				(item) =>
					item.kind === "remoteBranch" &&
					item.remoteBranch.remote === remote &&
					item.remoteBranch.branch === branch,
			);
			if (inOverflow) {
				return HtmlCommand.Focus.make({
					ref: branchContextMenuOverflowOpenerRef,
					options: { preventScroll: true },
				}).pipe(Command.asNoop);
			}
			return null;
		},
	});
}

export const graphViewIpcLayers = Layer.mergeAll(
	LoadGraphSnapshot.layer,
	LoadNextHistoryPage.layer,
	ReloadGraphPages.layer,
).pipe(
	Layer.provideMerge(
		Layer.mergeAll(GraphIpc.layerTauri, WorkingCopyIpc.layerTauri),
	),
);
