import { Layer, Schema } from "effect";
import { Command, Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { focusBranchContextMenuItemCommand } from "../branches";
import { OperationStateKey } from "../components";
import {
	OpenPullRequestUrl,
	PullRequestsIpc,
	PullRequestStateKey,
} from "../pull-requests";
import * as branchActions from "./graph-branch-actions";
import {
	CreateBranch,
	DeleteLocalBranch,
	graphBranchCommandLayers,
} from "./graph-branch-commands";
import {
	CheckoutBranch,
	graphCheckoutCommandLayers,
	StashAndSwitch,
} from "./graph-checkout-commands";
import { checkoutUpdateHandlers } from "./graph-checkout-update";
import {
	applyGraphPlan,
	applySelectionPlan,
	focusContextMenuOpenerCommand,
	graphViewIpcLayers,
	LoadGraphSnapshot,
	LoadNextHistoryPage,
	withCompletedOperationRevision,
} from "./graph-commands";
import {
	openConflictViewPatch,
	saveConflictDraftPatch,
	selectWorkingCopyEntryPatch,
} from "./graph-conflict-state";
import { ReloadGraphPages } from "./graph-reload-command";
import {
	CLEAR_OVERFLOW_PATCH,
	closeOverflowPatch,
	enterOverflowPatch,
	leaveOverflowPatch,
	toggleOverflowPatch,
} from "./graph-row-view";
import { graphStashCommandLayers } from "./graph-stash-commands";
import { stashUpdateHandlers } from "./graph-stash-update";
import { createInitialGraphModel } from "./graph-initial-model";
import {
	GraphViewEvents,
	GraphViewMessage,
	GraphViewModel,
	worktreeActivatedEvent,
} from "./graph-view-model";
import { renderGraphView } from "./graph-view-render";
import {
	CLEARED_SELECTION_PATCH,
	pruneVisibleOverflow,
	selectRowPatch,
} from "./graph-view-state";
import * as transitions from "./graph-view-transitions";
import { createViewportHeightMount } from "./graph-viewport-mount";

export {
	CheckoutBranch,
	CreateBranch,
	DeleteLocalBranch,
	GraphViewEvents,
	LoadGraphSnapshot,
	LoadNextHistoryPage,
	ReloadGraphPages,
	StashAndSwitch,
};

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
		pullRequests: PullRequestStateKey,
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
		RequestedReload: ($) =>
			applyGraphPlan($, transitions.transitionRequestedReload($.model)),
		ReceivedRepositoryChanged: ($, { repositoryId }) =>
			applyGraphPlan(
				$,
				transitions.transitionRepositoryChanged(
					$.model,
					$.props.repositoryId,
					repositoryId,
				),
			),
		SucceededLoadSnapshot: ($, payload) =>
			applyGraphPlan(
				$,
				withCompletedOperationRevision(
					transitions.transitionSucceededLoadSnapshot($.model, payload),
					$.reads.operations,
					$.props.repositoryId,
				),
			),
		FailedLoadSnapshot: ($, { error, generation }) =>
			applyGraphPlan(
				$,
				transitions.transitionFailedLoadSnapshot($.model, error, generation),
			),
		SucceededReloadGraph: ($, payload) =>
			applyGraphPlan(
				$,
				withCompletedOperationRevision(
					transitions.transitionSucceededReloadGraph($.model, payload),
					$.reads.operations,
					$.props.repositoryId,
				),
			),
		FailedReloadGraph: ($, { error, generation }) =>
			applyGraphPlan(
				$,
				transitions.transitionFailedReloadGraph($.model, error, generation),
			),
		DismissedReloadError: ($) => $.evolve({ reloadError: null }),
		DismissedWorkingCopyError: ($) => $.evolve({ workingCopyError: null }),
		Scrolled: ($, { top }) =>
			applyGraphPlan(
				$,
				transitions.planNextPageTransition(
					pruneVisibleOverflow({ ...$.model, scrollTop: Math.max(0, top) }),
				),
			),
		ResizedViewport: ($, { height }) =>
			height <= 0 || height === $.model.viewportHeight
				? $.model
				: applyGraphPlan(
						$,
						transitions.planNextPageTransition(
							pruneVisibleOverflow({ ...$.model, viewportHeight: height }),
						),
					),
		ClickedRow: ($, { rowId }) => $.evolve(selectRowPatch($.model, rowId)),
		ClearedSelection: ($) => $.evolve(CLEARED_SELECTION_PATCH),
		SelectedWorkingCopyEntry: ($, { entryKey }) =>
			$.evolve(selectWorkingCopyEntryPatch($.model, entryKey)),
		SelectedParentCommit: ($, { hash }) =>
			applySelectionPlan(
				$,
				transitions.transitionSelectedParentCommit($.model, hash),
			),
		ClickedWorktree: ($, { worktree }) =>
			$.evolve(CLEAR_OVERFLOW_PATCH).emit(
				worktreeActivatedEvent($.props.repositoryId, worktree),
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
			$.evolve(closeOverflowPatch($.model.hoverOverflowRowId)),
		PressedRowNav: ($, { direction }) =>
			applySelectionPlan($, transitions.transitionRowNav($.model, direction)),
		SucceededLoadNextPage: ($, { page, generation }) =>
			applyGraphPlan(
				$,
				transitions.transitionSucceededNextPage($.model, page, generation),
			),
		FailedLoadNextPage: ($, { error, generation }) =>
			transitions.transitionFailedNextPage($.model, error, generation),
		RetriedNextPage: ($) =>
			applyGraphPlan($, transitions.transitionRetriedNextPage($.model)),
		DismissedNextPageError: ($) => $.evolve({ nextPageError: null }),
		OpenedCommitMenu: ($, args) => {
			const next = branchActions.openCommitMenuTransition(
				$.reads.operations,
				$.props.repositoryId,
				args,
			);
			return $.evolve(next.patch).run(next.cmd);
		},
		OpenedBranchMenu: ($, args) => {
			const next = branchActions.openBranchMenuTransition(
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
				branchActions.requestCreateBranchPatch(
					$.model,
					$.reads.operations,
					$.props.repositoryId,
					args,
				),
			),
		RequestedDeleteBranch: ($, args) =>
			$.evolve(
				branchActions.requestDeleteBranchPatch(
					$.model,
					$.reads.operations,
					$.props.repositoryId,
					args,
				),
			),
		ClosedBranchDialog: ($) => $.evolve({ branchDialog: null }),
		ConfirmedCreateBranch: ($, args) => {
			const cmd = branchActions.planConfirmedCreateBranch(
				$.props.repositoryId,
				$.reads.operations,
				$.model.branchDialog,
				args,
			);
			return cmd === null
				? $.model
				: $.evolve({ branchDialog: null, branchError: null }).run(cmd);
		},
		SucceededCreateBranch: ($, args) =>
			applyGraphPlan($, branchActions.applyCreateBranchResult($.model, args)),
		FailedCreateBranch: ($, { error }) =>
			applyGraphPlan(
				$,
				branchActions.reloadOnFailedCreateBranch($.model, error),
			),
		ConfirmedDeleteBranch: ($, args) => {
			const cmd = branchActions.planConfirmedDeleteBranch(
				$.props.repositoryId,
				$.reads.operations,
				args,
			);
			return cmd === null
				? $.model
				: $.evolve({ branchDialog: null, branchError: null }).run(cmd);
		},
		SucceededDeleteBranch: ($, { result }) =>
			applyGraphPlan(
				$,
				branchActions.applyDeleteLocalBranchResult($.model, result),
			),
		FailedDeleteBranch: ($, { error }) =>
			$.evolve({ branchError: { action: "Delete branch", error, note: null } }),
		RequestedOpenWorktreeFromDialog: ($, { worktree }) =>
			$.evolve({ branchDialog: null }).emit(
				worktreeActivatedEvent($.props.repositoryId, worktree),
			),
		DismissedBranchError: ($) => $.evolve({ branchError: null }),
		ClickedPullRequestBadge: ($, { url }) =>
			$.evolve({ pullRequestError: null }).run(
				OpenPullRequestUrl.make({ url }).pipe(
					Command.match({
						onSuccess: () => GraphViewMessage.SucceededOpenPullRequest(),
						onFailure: (error) =>
							GraphViewMessage.FailedOpenPullRequest({ error }),
					}),
				),
			),
		SucceededOpenPullRequest: ($) => $.model,
		FailedOpenPullRequest: ($, { error }) =>
			$.evolve({ pullRequestError: error }),
		DismissedPullRequestError: ($) => $.evolve({ pullRequestError: null }),
		WorkingCopyDialogOpenChanged: ($, { open }) =>
			$.evolve({ workingCopyDialogOpen: open }),
		...checkoutUpdateHandlers,
		...stashUpdateHandlers,
		OpenedConflictView: ($) => {
			const patch = openConflictViewPatch($.model);
			return patch !== null ? $.evolve(patch) : $.model;
		},
		SelectedConflictFile: ($, { entryKey }) =>
			$.evolve({ selectedWorkingCopyEntryKey: entryKey }),
		ClosedConflictView: ($) => $.evolve({ conflictViewOpen: false }),
		UpdatedConflictDraft: ($, args) =>
			$.evolve(saveConflictDraftPatch($.model, args)),
		ResolvedConflictFile: ($) =>
			$.model.reloading
				? $.model
				: applyGraphPlan($, transitions.transitionRequestedReload($.model)),
		ChangedOperationState: ($) => {
			const plan = branchActions.reloadOnCompletedOperation(
				$.props.repositoryId,
				$.reads.operations,
				$.model,
			);
			return plan !== null ? applyGraphPlan($, plan) : $.model;
		},
	},
	subscriptions: ({ model }) => branchActions.graphSubscriptions(model),
	view: (h, model) =>
		renderGraphView(
			h,
			h.props.repositoryName,
			h.props.repositoryId,
			model,
			h.reads.operations,
			h.reads.pullRequests,
			createViewportHeightMount(h.props.repositoryId, model),
		),
});

export const GraphView = GraphViewNoDeps.pipe(
	Component.provide(
		Layer.mergeAll(
			graphViewIpcLayers,
			graphBranchCommandLayers,
			graphCheckoutCommandLayers,
			graphStashCommandLayers,
			OpenPullRequestUrl.layer.pipe(
				Layer.provideMerge(PullRequestsIpc.layerTauri),
			),
		),
	),
);
