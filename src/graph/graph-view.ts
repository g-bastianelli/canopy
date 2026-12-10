import { Layer, Schema } from "effect";
import { Command, Component, Mount, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html";
import { WorktreeActivation } from "../worktrees";
import { LoadGraphSnapshot, LoadNextHistoryPage } from "./graph-commands";
import { GraphIpc } from "./graph-ipc";
import {
	resolveCommitHashSelection,
	resolveRowNavSelection,
} from "./graph-selection";
import {
	applyNextPageLoaded,
	applySnapshotFailure,
	applySnapshotLoaded,
	createInitialGraphModel,
	GraphViewMessage,
	GraphViewModel,
	needsNextPage,
	pruneVisibleOverflow,
} from "./graph-view-model";
import { renderGraphView, selectedRowRef } from "./graph-view-render";
import { ObserveViewportHeight } from "./graph-viewport-mount";

export { LoadGraphSnapshot, LoadNextHistoryPage, ObserveViewportHeight };

function planNextPage(repositoryId: string, nextModel: GraphViewModel) {
	const offset = needsNextPage(nextModel);
	if (offset === null) {
		return { model: nextModel, command: null } as const;
	}
	const generation = nextModel.nextPageGeneration + 1;
	return {
		model: {
			...nextModel,
			loadingNextPage: true,
			nextPageError: null,
			nextPageGeneration: generation,
		},
		command: LoadNextHistoryPage.make({
			repositoryId,
			offset,
			generation,
		}),
	} as const;
}

function applyRowSelection(
	repositoryId: string,
	model: GraphViewModel,
	selection: { readonly rowId: string; readonly scrollTop: number },
) {
	const scrollChanged = selection.scrollTop !== model.scrollTop;
	const nextModel: GraphViewModel = {
		...model,
		selectedRowId: selection.rowId,
		openOverflowRowId: null,
		hoverOverflowRowId: null,
		suppressedHoverOverflowRowId: null,
		scrollTop: selection.scrollTop,
		keyboardScrollRevision: scrollChanged
			? model.keyboardScrollRevision + 1
			: model.keyboardScrollRevision,
	};
	const planned = planNextPage(repositoryId, nextModel);
	const focusCmd = HtmlCommand.Focus.make({
		ref: selectedRowRef,
		options: { preventScroll: true },
	}).pipe(Command.asNoop);
	return {
		model: planned.model,
		nextPageCmd: planned.command,
		focusCmd,
	} as const;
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
			if ($.model.phase === "loading") {
				return $.model;
			}
			const generation = $.model.requestGeneration + 1;
			return $.evolve({
				phase: "loading",
				snapshotError: null,
				loadingNextPage: false,
				nextPageError: null,
				blockedNextPageOffset: null,
				openOverflowRowId: null,
				hoverOverflowRowId: null,
				suppressedHoverOverflowRowId: null,
				requestGeneration: generation,
			}).run(
				LoadGraphSnapshot.make({
					repositoryId: $.props.repositoryId,
					generation,
				}),
			);
		},
		SucceededLoadSnapshot: ($, { snapshot, generation }) => {
			if (generation !== $.model.requestGeneration) {
				return $.model;
			}
			const planned = planNextPage(
				$.props.repositoryId,
				applySnapshotLoaded($.model, snapshot),
			);
			return planned.command !== null
				? $.set(planned.model).run(planned.command)
				: planned.model;
		},
		FailedLoadSnapshot: ($, { error, generation }) =>
			applySnapshotFailure($.model, error, generation),
		Scrolled: ($, { top }) => {
			const planned = planNextPage(
				$.props.repositoryId,
				pruneVisibleOverflow({ ...$.model, scrollTop: Math.max(0, top) }),
			);
			return planned.command !== null
				? $.set(planned.model).run(planned.command)
				: planned.model;
		},
		ResizedViewport: ($, { height }) => {
			if (height <= 0 || height === $.model.viewportHeight) return $.model;
			const planned = planNextPage(
				$.props.repositoryId,
				pruneVisibleOverflow({ ...$.model, viewportHeight: height }),
			);
			return planned.command !== null
				? $.set(planned.model).run(planned.command)
				: planned.model;
		},
		ClickedRow: ($, { rowId }) =>
			$.evolve({
				selectedRowId: rowId,
				openOverflowRowId: null,
				hoverOverflowRowId: null,
				suppressedHoverOverflowRowId: null,
			}),
		ClearedSelection: ($) => $.evolve({ selectedRowId: null }),
		SelectedParentCommit: ($, { hash }) => {
			if ($.model.data === null) {
				return $.model;
			}
			const selection = resolveCommitHashSelection(
				$.model.data.rows,
				hash,
				$.model.scrollTop,
				$.model.viewportHeight,
			);
			if (selection === null) {
				return $.model;
			}
			const applied = applyRowSelection(
				$.props.repositoryId,
				$.model,
				selection,
			);
			return applied.nextPageCmd !== null
				? $.set(applied.model).run(applied.nextPageCmd, applied.focusCmd)
				: $.set(applied.model).run(applied.focusCmd);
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
			if ($.model.data === null) {
				return $.model;
			}
			const selection = resolveRowNavSelection(
				$.model.data.rows,
				$.model.selectedRowId,
				direction,
				$.model.scrollTop,
				$.model.viewportHeight,
			);
			if (selection === null) {
				return $.model;
			}
			const applied = applyRowSelection(
				$.props.repositoryId,
				$.model,
				selection,
			);
			return applied.nextPageCmd !== null
				? $.set(applied.model).run(applied.nextPageCmd, applied.focusCmd)
				: $.set(applied.model).run(applied.focusCmd);
		},
		SucceededLoadNextPage: ($, { page, generation }) => {
			if (generation !== $.model.nextPageGeneration || $.model.data === null) {
				return $.model;
			}
			const planned = planNextPage($.props.repositoryId, {
				...$.model,
				data: applyNextPageLoaded($.model.data, page),
				loadingNextPage: false,
				nextPageError: null,
				blockedNextPageOffset: null,
			});
			return planned.command !== null
				? $.set(planned.model).run(planned.command)
				: planned.model;
		},
		FailedLoadNextPage: ($, { error, generation }) =>
			generation === $.model.nextPageGeneration
				? $.evolve({
						loadingNextPage: false,
						nextPageError: error,
						blockedNextPageOffset: $.model.data?.nextOffset ?? null,
					})
				: $.model,
		RetriedNextPage: ($) => {
			if (
				$.model.data === null ||
				$.model.data.nextOffset === null ||
				$.model.loadingNextPage
			) {
				return $.model;
			}
			const nextPageGeneration = $.model.nextPageGeneration + 1;
			return $.evolve({
				loadingNextPage: true,
				nextPageError: null,
				blockedNextPageOffset: null,
				nextPageGeneration,
			}).run(
				LoadNextHistoryPage.make({
					repositoryId: $.props.repositoryId,
					offset: $.model.data.nextOffset,
					generation: nextPageGeneration,
				}),
			);
		},
		DismissedNextPageError: ($) => $.evolve({ nextPageError: null }),
	},
	subscriptions: ({ model }) => {
		const hasVisibleOverflow =
			model.openOverflowRowId !== null || model.hoverOverflowRowId !== null;
		return [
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
		Layer.mergeAll(LoadGraphSnapshot.layer, LoadNextHistoryPage.layer).pipe(
			Layer.provideMerge(GraphIpc.layerTauri),
		),
	),
);
