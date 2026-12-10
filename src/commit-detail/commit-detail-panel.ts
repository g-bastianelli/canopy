import { Effect, Layer, Queue, Schema, Stream } from "effect";
import { Command, Component, Mount } from "effect/ui";
import { Html } from "effect/ui/html";
import { CommitDetailIpc } from "./commit-detail-ipc";
import {
	applyDetailFailure,
	applyDetailLoaded,
	applyFileDiffFailure,
	applyFileDiffLoaded,
	beginFileDiffLoad,
	CommitDetailEvents,
	CommitDetailMessage,
	CommitDetailModel,
	createInitialCommitDetailModel,
} from "./commit-detail-model";
import { renderCommitDetailPanel } from "./commit-detail-view";

export class LoadCommitDetail extends Command.Service<LoadCommitDetail>()(
	"commit-detail/LoadCommitDetail",
	{
		args: {
			repositoryId: Schema.String,
			commitHash: Schema.String,
			generation: Schema.Finite,
		},
		success: CommitDetailMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* CommitDetailIpc;
			return (args: {
				readonly repositoryId: string;
				readonly commitHash: string;
				readonly generation: number;
			}) =>
				ipc.getCommitDetail(args.repositoryId, args.commitHash).pipe(
					Effect.match({
						onSuccess: (detail) =>
							CommitDetailMessage.SucceededLoadDetail({
								detail,
								generation: args.generation,
							}),
						onFailure: (error) =>
							CommitDetailMessage.FailedLoadDetail({
								error,
								generation: args.generation,
							}),
					}),
				);
		}),
	);
}

export class LoadCommitFileDiff extends Command.Service<LoadCommitFileDiff>()(
	"commit-detail/LoadCommitFileDiff",
	{
		args: {
			repositoryId: Schema.String,
			commitHash: Schema.String,
			pathBytes: Schema.Array(Schema.Finite),
			oldPathBytes: Schema.NullOr(Schema.Array(Schema.Finite)),
			generation: Schema.Finite,
		},
		success: CommitDetailMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* CommitDetailIpc;
			return (args: {
				readonly repositoryId: string;
				readonly commitHash: string;
				readonly pathBytes: ReadonlyArray<number>;
				readonly oldPathBytes: ReadonlyArray<number> | null;
				readonly generation: number;
			}) =>
				ipc
					.getCommitFileDiff(
						args.repositoryId,
						args.commitHash,
						args.pathBytes,
						args.oldPathBytes,
					)
					.pipe(
						Effect.match({
							onSuccess: (diff) =>
								CommitDetailMessage.SucceededLoadFileDiff({
									diff,
									generation: args.generation,
								}),
							onFailure: (error) =>
								CommitDetailMessage.FailedLoadFileDiff({
									error,
									generation: args.generation,
								}),
						}),
					);
		}),
	);
}

export class CopyCommitHash extends Command.Service<CopyCommitHash>()(
	"commit-detail/CopyCommitHash",
	{
		args: { hash: Schema.String, generation: Schema.Finite },
		success: CommitDetailMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* CommitDetailIpc;
			return (args: { readonly hash: string; readonly generation: number }) =>
				ipc.copyText(args.hash).pipe(
					Effect.match({
						onSuccess: () =>
							CommitDetailMessage.SucceededCopyHash({
								generation: args.generation,
							}),
						onFailure: (error) =>
							CommitDetailMessage.FailedCopyHash({
								error,
								generation: args.generation,
							}),
					}),
				);
		}),
	);
}

export const ObserveDiffViewport = Mount.makeStream(
	"ObserveDiffViewport",
	{
		args: { diffGeneration: Schema.Finite },
	},
	(node: HTMLElement, _initialArgs, changes) =>
		Stream.callback<number>(
			Effect.fnUntraced(function* (queue) {
				let lastGeneration = _initialArgs.diffGeneration;
				const emitHeight = () => {
					if (typeof node.clientHeight === "number" && node.clientHeight > 0) {
						Queue.offerUnsafe(queue, node.clientHeight);
					}
				};

				emitHeight();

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
						if (args.diffGeneration !== lastGeneration) {
							lastGeneration = args.diffGeneration;
							node.scrollTop = 0;
						}
						emitHeight();
					}),
				).pipe(Effect.forkScoped);
			}),
		),
);

function isStringSet(value: unknown): value is ReadonlySet<string> {
	return value instanceof Set;
}

const LoadedCommitHashesSchema =
	Schema.declare<ReadonlySet<string>>(isStringSet);

export const CommitDetailPanelNoDeps = Html.component({
	name: "CommitDetailPanel",
	props: Schema.Struct({
		repositoryId: Schema.String,
		commitHash: Schema.String,
		loadedCommitHashes: LoadedCommitHashesSchema,
	}),
	model: CommitDetailModel,
	message: CommitDetailMessage,
	events: CommitDetailEvents,
}).make({
	init: ($) => {
		const model = createInitialCommitDetailModel();
		return $.set(model).run(
			LoadCommitDetail.make({
				repositoryId: $.props.repositoryId,
				commitHash: $.props.commitHash,
				generation: model.detailGeneration,
			}),
		);
	},
	update: {
		RequestedRetryDetail: ($) => {
			const generation = $.model.detailGeneration + 1;
			return $.evolve({
				phase: "loading",
				detailError: null,
				detailGeneration: generation,
			}).run(
				LoadCommitDetail.make({
					repositoryId: $.props.repositoryId,
					commitHash: $.props.commitHash,
					generation,
				}),
			);
		},
		SucceededLoadDetail: ($, { detail, generation }) =>
			applyDetailLoaded($.model, detail, generation),
		FailedLoadDetail: ($, { error, generation }) =>
			applyDetailFailure($.model, error, generation),
		ClickedCopyHash: ($) => {
			const copyGeneration = $.model.copyGeneration + 1;
			return $.evolve({
				copyState: "idle",
				copyError: null,
				copyGeneration,
			}).run(
				CopyCommitHash.make({
					hash: $.model.detail?.hash ?? $.props.commitHash,
					generation: copyGeneration,
				}),
			);
		},
		SucceededCopyHash: ($, { generation }) =>
			generation === $.model.copyGeneration
				? $.evolve({ copyState: "copied", copyError: null })
				: $.model,
		FailedCopyHash: ($, { error, generation }) =>
			generation === $.model.copyGeneration
				? $.evolve({ copyState: "error", copyError: error })
				: $.model,
		ClickedParentHash: ($, { hash }) =>
			$.emit(CommitDetailEvents.SelectedParent({ hash })),
		ClickedClose: ($) => $.emit(CommitDetailEvents.RequestedClose()),
		ClickedFile: ($, { file }) => {
			const next = beginFileDiffLoad($.model, file);
			return $.set(next.model).run(
				LoadCommitFileDiff.make({
					repositoryId: $.props.repositoryId,
					commitHash: $.model.detail?.hash ?? $.props.commitHash,
					pathBytes: file.pathBytes,
					oldPathBytes: file.oldPathBytes,
					generation: next.generation,
				}),
			);
		},
		RequestedRetryFileDiff: ($) => {
			if ($.model.selectedFile === null) {
				return $.model;
			}
			const file = $.model.selectedFile;
			const next = beginFileDiffLoad($.model, file);
			return $.set(next.model).run(
				LoadCommitFileDiff.make({
					repositoryId: $.props.repositoryId,
					commitHash: $.model.detail?.hash ?? $.props.commitHash,
					pathBytes: file.pathBytes,
					oldPathBytes: file.oldPathBytes,
					generation: next.generation,
				}),
			);
		},
		SucceededLoadFileDiff: ($, { diff, generation }) =>
			applyFileDiffLoaded($.model, diff, generation),
		FailedLoadFileDiff: ($, { error, generation }) =>
			applyFileDiffFailure($.model, error, generation),
		ScrolledDiff: ($, { top }) => $.evolve({ diffScrollTop: Math.max(0, top) }),
		ResizedDiffViewport: ($, { height }) =>
			height > 0 && height !== $.model.diffViewportHeight
				? $.evolve({ diffViewportHeight: height })
				: $.model,
	},
	view: (h, model) =>
		renderCommitDetailPanel(
			h,
			h.props.commitHash,
			h.props.loadedCommitHashes,
			model,
			ObserveDiffViewport({ diffGeneration: model.diffGeneration }).pipe(
				Mount.map((height) =>
					CommitDetailMessage.ResizedDiffViewport({ height }),
				),
			),
		),
});

export const CommitDetailPanel = CommitDetailPanelNoDeps.pipe(
	Component.provide(
		Layer.mergeAll(
			LoadCommitDetail.layer,
			LoadCommitFileDiff.layer,
			CopyCommitHash.layer,
		).pipe(Layer.provideMerge(CommitDetailIpc.layerTauri)),
	),
);
