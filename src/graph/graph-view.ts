import { Effect, Layer, Queue, Schema, Stream } from "effect";
import { Command, Component, Mount } from "effect/ui";
import { Html } from "effect/ui/html";
import { GraphIpc } from "./graph-ipc";
import { markGraphFirstPaint } from "./graph-timing";
import {
	applyNextPageLoaded,
	applySnapshotFailure,
	applySnapshotLoaded,
	createInitialGraphModel,
	GraphViewMessage,
	GraphViewModel,
	needsNextPage,
	resolveRowNavTarget,
} from "./graph-view-model";
import { renderGraphView } from "./graph-view-render";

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
			return (args: {
				readonly repositoryId: string;
				readonly generation: number;
			}) =>
				ipc.getGraphSnapshot(args.repositoryId).pipe(
					Effect.match({
						onSuccess: (snapshot) =>
							GraphViewMessage.SucceededLoadSnapshot({
								snapshot,
								generation: args.generation,
							}),
						onFailure: (error) =>
							GraphViewMessage.FailedLoadSnapshot({
								error,
								generation: args.generation,
							}),
					}),
				);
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

export const ObserveViewportHeight = Mount.makeStream(
	"ObserveViewportHeight",
	{ args: { repositoryId: Schema.String, ready: Schema.Boolean } },
	(node: HTMLElement, initialArgs, changes) =>
		Stream.callback<number>(
			Effect.fnUntraced(function* (queue) {
				let painted = false;
				const schedulePaintMark = (repositoryId: string, ready: boolean) => {
					if (painted || !ready) return;
					painted = true;
					if (typeof globalThis.requestAnimationFrame === "function") {
						globalThis.requestAnimationFrame(() => {
							globalThis.requestAnimationFrame(() => {
								markGraphFirstPaint(repositoryId);
							});
						});
					} else {
						markGraphFirstPaint(repositoryId);
					}
				};

				const emitHeight = () => {
					if (typeof node.clientHeight === "number" && node.clientHeight > 0) {
						Queue.offerUnsafe(queue, node.clientHeight);
					}
				};

				emitHeight();
				schedulePaintMark(initialArgs.repositoryId, initialArgs.ready);

				if (typeof globalThis.ResizeObserver === "function") {
					yield* Effect.acquireRelease(
						Effect.sync(() => {
							const observer = new globalThis.ResizeObserver(() => {
								emitHeight();
							});
							observer.observe(node);
							return observer;
						}),
						(observer) => Effect.sync(() => observer.disconnect()),
					);
				}

				yield* Stream.runForEach(changes, (args) =>
					Effect.sync(() => {
						emitHeight();
						schedulePaintMark(args.repositoryId, args.ready);
					}),
				).pipe(Effect.forkScoped);
			}),
		),
);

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

export const GraphViewNoDeps = Html.component({
	name: "GraphView",
	props: Schema.Struct({
		repositoryId: Schema.String,
		repositoryName: Schema.String,
	}),
	model: GraphViewModel,
	message: GraphViewMessage,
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
			const generation = $.model.requestGeneration + 1;
			return $.evolve({
				phase: "loading",
				snapshotError: null,
				loadingNextPage: false,
				nextPageError: null,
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
			const planned = planNextPage($.props.repositoryId, {
				...$.model,
				scrollTop: Math.max(0, top),
			});
			return planned.command !== null
				? $.set(planned.model).run(planned.command)
				: planned.model;
		},
		ResizedViewport: ($, { height }) => {
			if (height <= 0 || height === $.model.viewportHeight) {
				return $.model;
			}
			const planned = planNextPage($.props.repositoryId, {
				...$.model,
				viewportHeight: height,
			});
			return planned.command !== null
				? $.set(planned.model).run(planned.command)
				: planned.model;
		},
		ClickedRow: ($, { rowId }) => $.evolve({ selectedRowId: rowId }),
		PressedRowNav: ($, { direction }) => {
			if ($.model.data === null) {
				return $.model;
			}
			const targetId = resolveRowNavTarget(
				$.model.data.rows,
				$.model.selectedRowId,
				direction,
			);
			return targetId === null
				? $.model
				: $.evolve({ selectedRowId: targetId });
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
			});
			return planned.command !== null
				? $.set(planned.model).run(planned.command)
				: planned.model;
		},
		FailedLoadNextPage: ($, { error, generation }) =>
			generation === $.model.nextPageGeneration
				? $.evolve({ loadingNextPage: false, nextPageError: error })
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
	view: (h, model) =>
		renderGraphView(
			h,
			h.props.repositoryName,
			h.props.repositoryId,
			model,
			ObserveViewportHeight({
				repositoryId: h.props.repositoryId,
				ready: model.phase === "ready",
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
