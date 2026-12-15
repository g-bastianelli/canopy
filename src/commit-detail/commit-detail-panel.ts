import { Effect, Layer, Schema } from "effect";
import { Command, Component } from "effect/ui";
import { Html } from "effect/ui/html";
import type { ChangedFile } from "../ipc/bindings";
import { CommitDetailIpc } from "./commit-detail-ipc";
import {
	applyDetailFailure,
	applyDetailLoaded,
	changedFileKey,
	completeCommitDiff,
	CommitDetailEvents,
	CommitDetailMessage,
	CommitDetailModel,
	createInitialCommitDetailModel,
} from "./commit-detail-model";
import {
	initialReview,
	measureReview,
	jumpToFile,
	nextReviewFile,
	requestDiff,
	toggleReviewFile,
} from "./diff-review";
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

function loadDiff(
	props: { readonly repositoryId: string; readonly commitHash: string },
	file: ChangedFile,
	generation: number,
) {
	return LoadCommitFileDiff.make({
		repositoryId: props.repositoryId,
		commitHash: props.commitHash,
		pathBytes: file.pathBytes,
		oldPathBytes: file.oldPathBytes,
		generation,
	});
}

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
		reviewOpen: Schema.optionalKey(Schema.Boolean),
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
		ClickedCloseReview: ($) =>
			$.evolve({
				review: initialReview($.model.review.generation),
				files: {},
			}).emit(CommitDetailEvents.RequestedCloseReview()),
		ReviewClosed: ($) =>
			$.props.reviewOpen === false
				? $.evolve({
						review: initialReview($.model.review.generation),
						files: {},
					})
				: $.model,
		ToggledFile: ($, { key }) =>
			$.evolve({ review: toggleReviewFile($.model.review, key) }),
		ClickedFile: ($, { file }) => {
			const key = changedFileKey(file);
			const jumped = jumpToFile($.model.review, key);
			const needsLoad =
				$.model.files[key] === undefined && jumped.loadingKey !== key;
			const review = needsLoad ? requestDiff(jumped, key) : jumped;
			const step = $.evolve({ review }).emit(
				CommitDetailEvents.RequestedReview(),
			);
			return needsLoad
				? step.run(loadDiff($.props, file, review.generation))
				: step;
		},
		RequestedRetryFileDiff: ($, { file }) => {
			const key = changedFileKey(file);
			if ($.model.review.loadingKey === key) return $.model;
			const review = requestDiff($.model.review, key);
			return $.evolve({ review }).run(
				loadDiff($.props, file, review.generation),
			);
		},
		SucceededLoadFileDiff: ($, { diff, generation }) =>
			completeCommitDiff($.model, generation, { diff }),
		FailedLoadFileDiff: ($, { error, generation }) =>
			completeCommitDiff($.model, generation, { error }),
		MeasuredReview: ($, { window }) => {
			if ($.props.reviewOpen === false) return $.model;
			const { review: measured, files } = measureReview(
				$.model.review,
				$.model.files,
				window,
			);
			const key = nextReviewFile(measured, files, 0);
			const file =
				key === null
					? undefined
					: $.model.detail?.files.find((item) => changedFileKey(item) === key);
			if (key === null || file === undefined)
				return $.evolve({ review: measured, files });
			const review = requestDiff(measured, key);
			return $.evolve({ review, files }).run(
				loadDiff($.props, file, review.generation),
			);
		},
	},
	view: (h, model) =>
		renderCommitDetailPanel(
			h,
			h.props.commitHash,
			h.props.loadedCommitHashes,
			model,
			h.props.reviewOpen ?? model.review.target !== null,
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
