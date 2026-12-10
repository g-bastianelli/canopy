import { Layer, Schema } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html";
import { WorktreeActivation } from "../worktrees";
import { LoadGraphSnapshot, LoadNextHistoryPage } from "./graph-commands";
import { GraphIpc } from "./graph-ipc";
import {
	ReloadGraphPages,
	repositoryChangesStream,
} from "./graph-reload-command";
import { resolveCommitHashForRowId } from "./graph-selection";
import {
	createInitialGraphModel,
	GraphViewMessage,
	GraphViewModel,
	pruneVisibleOverflow,
} from "./graph-view-model";
import { renderGraphView, selectedRowRef } from "./graph-view-render";
import type {
	GraphTransitionAction,
	GraphTransitionPlan,
} from "./graph-view-transitions";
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

export { LoadGraphSnapshot, LoadNextHistoryPage, ReloadGraphPages };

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

function focusSelectedRowCmd() {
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
		SucceededLoadSnapshot: ($, { snapshot, generation }) => {
			const plan = transitionSucceededLoadSnapshot(
				$.model,
				snapshot,
				generation,
			);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		FailedLoadSnapshot: ($, { error, generation }) => {
			const plan = transitionFailedLoadSnapshot($.model, error, generation);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		SucceededReloadGraph: ($, { snapshot, extraPages, generation }) => {
			const plan = transitionSucceededReloadGraph(
				$.model,
				snapshot,
				extraPages,
				generation,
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
		Scrolled: ($, { top }) => {
			const plan = planNextPageTransition(
				pruneVisibleOverflow({ ...$.model, scrollTop: Math.max(0, top) }),
			);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		ResizedViewport: ($, { height }) => {
			if (height <= 0 || height === $.model.viewportHeight) {
				return $.model;
			}
			const plan = planNextPageTransition(
				pruneVisibleOverflow({ ...$.model, viewportHeight: height }),
			);
			const cmd = buildActionCommand($.props.repositoryId, plan.action);
			return cmd !== null ? $.set(plan.model).run(cmd) : plan.model;
		},
		ClickedRow: ($, { rowId }) =>
			$.evolve({
				selectedRowId: rowId,
				selectedCommitHash: resolveCommitHashForRowId(
					$.model.data?.rows,
					rowId,
				),
				openOverflowRowId: null,
				hoverOverflowRowId: null,
				suppressedHoverOverflowRowId: null,
			}),
		ClearedSelection: ($) =>
			$.evolve({ selectedRowId: null, selectedCommitHash: null }),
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
		ToggledOverflow: ($, { rowId }) => {
			if ($.model.openOverflowRowId === rowId) {
				return $.evolve({
					openOverflowRowId: null,
					hoverOverflowRowId: null,
					suppressedHoverOverflowRowId:
						$.model.hoverOverflowRowId === rowId ? rowId : null,
				});
			}
			return $.evolve({
				openOverflowRowId: rowId,
				hoverOverflowRowId: $.model.hoverOverflowRowId === rowId ? rowId : null,
				suppressedHoverOverflowRowId: null,
			});
		},
		EnteredOverflow: ($, { rowId }) =>
			$.model.suppressedHoverOverflowRowId === rowId
				? $.model
				: $.evolve({
						hoverOverflowRowId: rowId,
						...($.model.openOverflowRowId !== null &&
						$.model.openOverflowRowId !== rowId
							? { openOverflowRowId: null }
							: {}),
					}),
		LeftOverflow: ($, { rowId }) =>
			$.evolve({
				hoverOverflowRowId:
					$.model.hoverOverflowRowId === rowId
						? null
						: $.model.hoverOverflowRowId,
				suppressedHoverOverflowRowId:
					$.model.suppressedHoverOverflowRowId === rowId
						? null
						: $.model.suppressedHoverOverflowRowId,
			}),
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
	},
	subscriptions: ({ model }) => {
		const hasVisibleOverflow =
			model.openOverflowRowId !== null || model.hoverOverflowRowId !== null;
		return [
			Subscription.make("repositoryChanges", repositoryChangesStream),
			(hasVisibleOverflow || model.selectedRowId !== null) &&
				HtmlSubscription.shortcuts([
					{
						key: "Escape",
						message: hasVisibleOverflow
							? GraphViewMessage.ClosedOverflow()
							: GraphViewMessage.ClearedSelection(),
					},
				]),
		];
	},
	view: (h, model) =>
		renderGraphView(
			h,
			h.props.repositoryName,
			h.props.repositoryId,
			model,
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
		Layer.mergeAll(
			LoadGraphSnapshot.layer,
			LoadNextHistoryPage.layer,
			ReloadGraphPages.layer,
		).pipe(Layer.provideMerge(GraphIpc.layerTauri)),
	),
);
