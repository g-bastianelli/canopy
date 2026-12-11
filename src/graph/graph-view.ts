import { Layer, Schema } from "effect";
import { Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { focusBranchContextMenuItemCommand } from "../branches";
import { OperationStateKey } from "../components";
import { WorktreeActivation } from "../worktrees";
import {
	applyCreateBranchResult,
	applyDeleteLocalBranchResult,
	graphSubscriptions,
	openBranchMenuTransition,
	openCommitMenuTransition,
	planConfirmedCreateBranch,
	planConfirmedDeleteBranch,
	reloadOnCompletedOperation,
	reloadOnFailedCreateBranch,
	requestCreateBranchPatch,
	requestDeleteBranchPatch,
} from "./graph-branch-actions";
import {
	CreateBranch,
	DeleteLocalBranch,
	graphBranchCommandLayers,
} from "./graph-branch-commands";
import {
	buildActionCommand,
	focusContextMenuOpenerCommand,
	graphViewIpcLayers,
	LoadGraphSnapshot,
	LoadNextHistoryPage,
	resolveSelectionTransition,
	withCompletedOperationRevision,
} from "./graph-commands";
import { ReloadGraphPages } from "./graph-reload-command";
import {
	enterOverflowPatch,
	leaveOverflowPatch,
	toggleOverflowPatch,
} from "./graph-row-view";
import {
	createInitialGraphModel,
	GraphViewMessage,
	GraphViewModel,
} from "./graph-view-model";
import { renderGraphView } from "./graph-view-render";
import { pruneVisibleOverflow, selectRowPatch } from "./graph-view-state";
import {
	planNextPageTransition,
	transitionFailedLoadSnapshot,
	transitionFailedNextPage,
	transitionFailedReloadGraph,
	transitionRepositoryChanged,
	transitionRequestedReload,
	transitionRetriedNextPage,
	transitionRowNav,
	transitionSelectedParentCommit,
	transitionSucceededLoadSnapshot,
	transitionSucceededNextPage,
	transitionSucceededReloadGraph,
} from "./graph-view-transitions";
import { ObserveViewportHeight } from "./graph-viewport-mount";

export {
	CreateBranch,
	DeleteLocalBranch,
	LoadGraphSnapshot,
	LoadNextHistoryPage,
	ReloadGraphPages,
};

export const GraphViewEvents = UiSchema.TaggedEnum({
	WorktreeActivated: {
		repositoryId: Schema.String,
		worktree: WorktreeActivation,
	},
});
export type GraphViewEvents = typeof GraphViewEvents.Type;

export const GraphViewNoDeps = Html.component({
	name: "GraphView",
	props: Schema.Struct({
		repositoryId: Schema.String,
		repositoryName: Schema.String,
	}),
	model: GraphViewModel,
	message: GraphViewMessage,
	events: GraphViewEvents,
	reads: {
		operations: {
			owner: OperationStateKey,
			onChange: () => GraphViewMessage.ChangedOperationState(),
		},
	},
}).make({
	init: ($) => {
		const model = createInitialGraphModel();
		return $.set(model).run(
			LoadGraphSnapshot.make({
				repositoryId: $.props.repositoryId,
				generation: model.requestGeneration,
			}),
		);
	},
	update: {
		RequestedReload: ($) => {
			const plan = transitionRequestedReload($.model);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		ReceivedRepositoryChanged: ($, { repositoryId }) => {
			const plan = transitionRepositoryChanged(
				$.model,
				$.props.repositoryId,
				repositoryId,
			);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		SucceededLoadSnapshot: ($, payload) => {
			const plan = withCompletedOperationRevision(
				transitionSucceededLoadSnapshot($.model, payload),
				$.reads.operations,
				$.props.repositoryId,
			);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		FailedLoadSnapshot: ($, { error, generation }) => {
			const plan = transitionFailedLoadSnapshot($.model, error, generation);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		SucceededReloadGraph: ($, payload) => {
			const plan = withCompletedOperationRevision(
				transitionSucceededReloadGraph($.model, payload),
				$.reads.operations,
				$.props.repositoryId,
			);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		FailedReloadGraph: ($, { error, generation }) => {
			const plan = transitionFailedReloadGraph($.model, error, generation);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		DismissedReloadError: ($) => $.evolve({ reloadError: null }),
		DismissedWorkingCopyError: ($) => $.evolve({ workingCopyError: null }),
		Scrolled: ($, { top }) => {
			const plan = planNextPageTransition(
				pruneVisibleOverflow({ ...$.model, scrollTop: Math.max(0, top) }),
			);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		ResizedViewport: ($, { height }) => {
			if (height <= 0 || height === $.model.viewportHeight) return $.model;
			const plan = planNextPageTransition(
				pruneVisibleOverflow({ ...$.model, viewportHeight: height }),
			);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		ClickedRow: ($, { rowId }) => $.evolve(selectRowPatch($.model, rowId)),
		ClearedSelection: ($) =>
			$.evolve({
				selectedRowId: null,
				selectedCommitHash: null,
				selectedWorkingCopyEntryKey: null,
				workingCopyDialogOpen: false,
			}),
		SelectedWorkingCopyEntry: ($, { entryKey }) =>
			$.evolve({ selectedWorkingCopyEntryKey: entryKey }),
		SelectedParentCommit: ($, { hash }) => {
			const plan = transitionSelectedParentCommit($.model, hash);
			const next = resolveSelectionTransition($.props.repositoryId, plan);
			return next !== null ? $.set(next.model).run(...next.cmds) : plan.model;
		},
		ClickedWorktree: ($, { worktree }) =>
			$.evolve({
				openOverflowRowId: null,
				hoverOverflowRowId: null,
				suppressedHoverOverflowRowId: null,
			}).emit(
				GraphViewEvents.WorktreeActivated({
					repositoryId: $.props.repositoryId,
					worktree,
				}),
			),
		ToggledOverflow: ($, { rowId }) =>
			$.evolve(toggleOverflowPatch($.model, rowId)),
		EnteredOverflow: ($, { rowId }) =>
			$.model.suppressedHoverOverflowRowId === rowId
				? $.model
				: $.evolve(enterOverflowPatch($.model, rowId)),
		LeftOverflow: ($, { rowId }) =>
			$.evolve(leaveOverflowPatch($.model, rowId)),
		ClosedOverflow: ($) =>
			$.evolve({
				openOverflowRowId: null,
				hoverOverflowRowId: null,
				suppressedHoverOverflowRowId: $.model.hoverOverflowRowId,
			}),
		PressedRowNav: ($, { direction }) => {
			const plan = transitionRowNav($.model, direction);
			const next = resolveSelectionTransition($.props.repositoryId, plan);
			return next !== null ? $.set(next.model).run(...next.cmds) : plan.model;
		},
		SucceededLoadNextPage: ($, { page, generation }) => {
			const plan = transitionSucceededNextPage($.model, page, generation);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		FailedLoadNextPage: ($, { error, generation }) =>
			transitionFailedNextPage($.model, error, generation),
		RetriedNextPage: ($) => {
			const plan = transitionRetriedNextPage($.model);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		DismissedNextPageError: ($) => $.evolve({ nextPageError: null }),
		OpenedCommitMenu: ($, args) => {
			const next = openCommitMenuTransition(
				$.reads.operations,
				$.props.repositoryId,
				args,
			);
			return $.evolve(next.patch).run(next.cmd);
		},
		OpenedBranchMenu: ($, args) => {
			const next = openBranchMenuTransition(
				$.reads.operations,
				$.props.repositoryId,
				args,
			);
			return $.evolve(next.patch).run(next.cmd);
		},
		ClosedContextMenu: ($) => {
			const cmd = focusContextMenuOpenerCommand($.model);
			const next = $.evolve({ contextMenu: null });
			return cmd !== null ? next.run(cmd) : next;
		},
		NavigatedContextMenu: ($, { target }) =>
			$.set($.model).run(focusBranchContextMenuItemCommand(target)),
		RequestedCreateBranch: ($, args) =>
			$.evolve(
				requestCreateBranchPatch(
					$.model,
					$.reads.operations,
					$.props.repositoryId,
					args,
				),
			),
		RequestedDeleteBranch: ($, args) =>
			$.evolve(
				requestDeleteBranchPatch(
					$.model,
					$.reads.operations,
					$.props.repositoryId,
					args,
				),
			),
		ClosedBranchDialog: ($) => $.evolve({ branchDialog: null }),
		ConfirmedCreateBranch: ($, args) => {
			const cmd = planConfirmedCreateBranch(
				$.props.repositoryId,
				$.reads.operations,
				$.model.branchDialog,
				args,
			);
			return cmd === null
				? $.model
				: $.evolve({ branchDialog: null, branchError: null }).run(cmd);
		},
		SucceededCreateBranch: ($, args) => {
			const plan = applyCreateBranchResult($.model, args);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		FailedCreateBranch: ($, { error }) => {
			const plan = reloadOnFailedCreateBranch($.model, error);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		ConfirmedDeleteBranch: ($, args) => {
			const cmd = planConfirmedDeleteBranch(
				$.props.repositoryId,
				$.reads.operations,
				args,
			);
			return cmd === null
				? $.model
				: $.evolve({ branchDialog: null, branchError: null }).run(cmd);
		},
		SucceededDeleteBranch: ($, { result }) => {
			const plan = applyDeleteLocalBranchResult($.model, result);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		FailedDeleteBranch: ($, { error }) =>
			$.evolve({ branchError: { action: "Delete branch", error } }),
		RequestedOpenWorktreeFromDialog: ($, { worktree }) =>
			$.evolve({ branchDialog: null }).emit(
				GraphViewEvents.WorktreeActivated({
					repositoryId: $.props.repositoryId,
					worktree,
				}),
			),
		DismissedBranchError: ($) => $.evolve({ branchError: null }),
		WorkingCopyDialogOpenChanged: ($, { open }) =>
			$.evolve({ workingCopyDialogOpen: open }),
		ChangedOperationState: ($) => {
			const plan = reloadOnCompletedOperation(
				$.props.repositoryId,
				$.reads.operations,
				$.model,
			);
			if (plan === null) return $.model;
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
	},
	subscriptions: ({ model }) => graphSubscriptions(model),
	view: (h, model) =>
		renderGraphView(
			h,
			h.props.repositoryName,
			h.props.repositoryId,
			model,
			h.reads.operations,
			ObserveViewportHeight({
				repositoryId: h.props.repositoryId,
				ready: model.phase === "ready",
				keyboardScrollTop: model.scrollTop,
				keyboardScrollRevision: model.keyboardScrollRevision,
			}).pipe(
				Mount.map((height) => GraphViewMessage.ResizedViewport({ height })),
			),
		),
});

export const GraphView = GraphViewNoDeps.pipe(
	Component.provide(
		Layer.mergeAll(graphViewIpcLayers, graphBranchCommandLayers),
	),
);
