import { Effect, Layer, Schema } from "effect";
import { Command, Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { OperationStateKey, readOperationGate } from "../components";
import {
	applyAmendContextFailed,
	applyAmendContextLoaded,
	applyCommitFailed,
	applyCommitSucceeded,
	CommitFormEvents,
	CommitFormMessage,
	CommitFormModel,
	createInitialCommitFormModel,
	resolveAmendDisabledReason,
	resolveCommitDisabledReason,
	turnAmendOff,
	turnAmendOn,
} from "./commit-form-model";
import { renderCommitForm } from "./commit-form-view";
import { CommitIpc } from "./commit-ipc";
import { RepositoryOperationSchema } from "./working-copy-ipc-schemas";

export class LoadAmendContext extends Command.Service<LoadAmendContext>()(
	"working-copy/LoadAmendContext",
	{
		args: {
			repositoryId: Schema.String,
			generation: Schema.Finite,
		},
		success: CommitFormMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* CommitIpc;
			return (args: {
				readonly repositoryId: string;
				readonly generation: number;
			}) =>
				ipc.getAmendContext(args.repositoryId).pipe(
					Effect.match({
						onSuccess: (context) =>
							CommitFormMessage.SucceededLoadAmendContext({
								context,
								generation: args.generation,
							}),
						onFailure: (error) =>
							CommitFormMessage.FailedLoadAmendContext({
								error,
								generation: args.generation,
							}),
					}),
				);
		}),
	);
}

export class CreateCommit extends Command.Service<CreateCommit>()(
	"working-copy/CreateCommit",
	{
		args: {
			repositoryId: Schema.String,
			summary: Schema.String,
			description: Schema.String,
			amend: Schema.Boolean,
			expectedHeadHash: Schema.NullOr(Schema.String),
		},
		success: CommitFormMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* CommitIpc;
			return (args: {
				readonly repositoryId: string;
				readonly summary: string;
				readonly description: string;
				readonly amend: boolean;
				readonly expectedHeadHash: string | null;
			}) =>
				ipc
					.createCommit(
						args.repositoryId,
						args.summary,
						args.description,
						args.amend,
						args.expectedHeadHash,
					)
					.pipe(
						Effect.match({
							onSuccess: (result) =>
								CommitFormMessage.SucceededCommit({ result }),
							onFailure: (error) =>
								CommitFormMessage.FailedCommit({
									error,
									amend: args.amend,
								}),
						}),
					);
		}),
	);
}

export const CommitFormNoDeps = Html.component({
	name: "CommitForm",
	props: Schema.Struct({
		repositoryId: Schema.String,
		headCommitHash: Schema.NullOr(Schema.String),
		stagedCount: Schema.Finite,
		operation: RepositoryOperationSchema,
	}),
	model: CommitFormModel,
	message: CommitFormMessage,
	events: CommitFormEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: () => createInitialCommitFormModel(),
	update: {
		UpdatedSummary: ($, { value }) => $.evolve({ summary: value }),
		UpdatedDescription: ($, { value }) => $.evolve({ description: value }),
		ToggledAmend: ($) => {
			const gate = readOperationGate($.reads.operations, $.props.repositoryId);
			if (gate.busy || $.model.submitting) {
				return $.model;
			}
			if ($.model.amend) {
				return $.set(turnAmendOff($.model));
			}
			if (
				resolveAmendDisabledReason(
					$.props.headCommitHash,
					$.props.operation,
				) !== null
			) {
				return $.model;
			}
			const next = turnAmendOn($.model);
			return $.set(next.model).run(
				LoadAmendContext.make({
					repositoryId: $.props.repositoryId,
					generation: next.generation,
				}),
			);
		},
		SucceededLoadAmendContext: ($, { context, generation }) => {
			const next = applyAmendContextLoaded($.model, context, generation);
			return next.requestReload
				? $.set(next.model).emit(CommitFormEvents.RequestedReload())
				: $.set(next.model);
		},
		FailedLoadAmendContext: ($, { error, generation }) =>
			$.set(applyAmendContextFailed($.model, error, generation)),
		Submitted: ($) => {
			const gate = readOperationGate($.reads.operations, $.props.repositoryId);
			const amendDisabledReason = resolveAmendDisabledReason(
				$.props.headCommitHash,
				$.props.operation,
			);
			const disabledReason = resolveCommitDisabledReason({
				summary: $.model.summary,
				stagedCount: $.props.stagedCount,
				headCommitHash: $.props.headCommitHash,
				amend: $.model.amend,
				loadingAmend: $.model.loadingAmend,
				amendHeadHash: $.model.amendHeadHash,
				amendDisabledReason,
				submitting: $.model.submitting,
				busy: gate.busy,
				runningOperation: gate.operation,
			});
			if (disabledReason !== null) {
				return $.model;
			}
			return $.evolve({
				submitting: true,
				commitError: null,
				commitErrorAction: null,
				amendError: null,
			}).run(
				CreateCommit.make({
					repositoryId: $.props.repositoryId,
					summary: $.model.summary,
					description: $.model.description,
					amend: $.model.amend,
					expectedHeadHash: $.model.amend ? $.model.amendHeadHash : null,
				}),
			);
		},
		SucceededCommit: ($, { result }) =>
			$.set(applyCommitSucceeded($.model)).emit(
				CommitFormEvents.Committed({
					hash: result.hash,
					amended: result.amended,
				}),
			),
		FailedCommit: ($, { error, amend }) =>
			$.set(applyCommitFailed($.model, error, amend)),
		DismissedCommitError: ($) =>
			$.evolve({ commitError: null, commitErrorAction: null }),
		DismissedAmendError: ($) => $.evolve({ amendError: null }),
	},
	view: (h, model) =>
		renderCommitForm(
			h,
			h.props,
			model,
			readOperationGate(h.reads.operations, h.props.repositoryId),
		),
});

export const CommitForm = CommitFormNoDeps.pipe(
	Component.provide(
		Layer.mergeAll(LoadAmendContext.layer, CreateCommit.layer).pipe(
			Layer.provideMerge(CommitIpc.layerTauri),
		),
	),
);
