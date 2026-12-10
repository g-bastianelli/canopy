import { Effect, Layer, Schema } from "effect";
import { Command, Component, UiSchema, View } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import {
	OperationStateKey,
	readOperationGate,
	renderCommandErrorNotice,
} from "../components";
import type { BranchNameValidation } from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import { BranchesIpc } from "./branches-ipc";
import { BranchNameValidationSchema } from "./branches-ipc-schemas";

const branchNameInputRef = Html.ref("CreateBranchNameInput", "input");

export const CreateBranchDialogModel = Schema.Struct({
	draft: Schema.String,
	validationError: Schema.NullOr(Schema.String),
	commandError: Schema.NullOr(CommandErrorSchema),
	validating: Schema.Boolean,
	validationGeneration: Schema.Finite,
});
export type CreateBranchDialogModel = typeof CreateBranchDialogModel.Type;

export const CreateBranchDialogMessage = UiSchema.TaggedEnum({
	UpdatedDraft: { value: Schema.String },
	Submitted: {},
	SucceededValidate: {
		result: BranchNameValidationSchema,
		generation: Schema.Finite,
	},
	FailedValidate: {
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	ClickedCancel: {},
});
export type CreateBranchDialogMessage = typeof CreateBranchDialogMessage.Type;

export class ValidateNewBranchName extends Command.Service<ValidateNewBranchName>()(
	"branches/ValidateNewBranchName",
	{
		args: {
			repositoryId: Schema.String,
			branchName: Schema.String,
			generation: Schema.Finite,
		},
		success: CreateBranchDialogMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* BranchesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly branchName: string;
				readonly generation: number;
			}) =>
				ipc.validateNewBranchName(args.repositoryId, args.branchName).pipe(
					Effect.match({
						onSuccess: (result) =>
							CreateBranchDialogMessage.SucceededValidate({
								result,
								generation: args.generation,
							}),
						onFailure: (error) =>
							CreateBranchDialogMessage.FailedValidate({
								error,
								generation: args.generation,
							}),
					}),
				);
		}),
	);
}

export const CreateBranchDialogEvents = UiSchema.TaggedEnum({
	Confirmed: {
		branchName: Schema.String,
		commitHash: Schema.String,
	},
	Closed: {},
});
export type CreateBranchDialogEvents = typeof CreateBranchDialogEvents.Type;

function assertNeverValidation(value: never): never {
	throw new Error(`Unexpected branch validation: ${JSON.stringify(value)}`);
}

function handleValidationResult(
	result: BranchNameValidation,
):
	| { readonly kind: "valid"; readonly branchName: string }
	| { readonly kind: "rejected"; readonly reason: string } {
	switch (result.kind) {
		case "valid": {
			return { kind: "valid", branchName: result.branch };
		}
		case "invalidName":
		case "alreadyExists": {
			return { kind: "rejected", reason: result.reason };
		}
		default: {
			return assertNeverValidation(result);
		}
	}
}

function renderCreateBranchDialogView(
	h: Html.H<CreateBranchDialogMessage>,
	props: {
		readonly repositoryId: string;
		readonly commitHash: string;
		readonly commitSubject: string;
	},
	model: CreateBranchDialogModel,
	busy: boolean,
) {
	const hasInlineError = model.validationError !== null;
	const errorId = "create-branch-validation-error";
	const shortSha = props.commitHash.slice(0, 7);

	return h.dialog
		.modal(true)
		.class("branch-dialog")
		.attrs({
			"aria-labelledby": "create-branch-dialog-title",
			"data-dialog": "create-branch",
		})
		.on("cancel", CreateBranchDialogMessage.ClickedCancel())
		.children(
			h.form
				.class("branch-dialog-form")
				.on("submit", CreateBranchDialogMessage.Submitted())
				.children(
					h.div
						.class("branch-dialog-header")
						.children(
							h.h2
								.attrs({ id: "create-branch-dialog-title" })
								.class("branch-dialog-title")
								.children("Create branch"),
						),
					h.p
						.class("branch-dialog-context")
						.children(
							"Branch from ",
							h.code.class("branch-dialog-sha").children(shortSha),
							props.commitSubject.length > 0
								? ` \u2014 ${props.commitSubject}`
								: "",
						),
					h.div.class("branch-dialog-field").children(
						h.label
							.attr("for", "create-branch-name-input")
							.class("branch-dialog-label")
							.children("Branch name"),
						h.input
							.ref(branchNameInputRef)
							.attrs({
								id: "create-branch-name-input",
								name: "branchName",
								type: "text",
								placeholder: "feat/my-branch",
								autocomplete: "off",
								spellcheck: "false",
								"aria-invalid": `${hasInlineError}`,
								...(hasInlineError ? { "aria-describedby": errorId } : {}),
							})
							.class(
								"branch-dialog-input",
								...(hasInlineError ? ["branch-dialog-input-error"] : []),
							)
							.disabled(busy || model.validating)
							.value(model.draft)
							.on("input", ({ value }) =>
								CreateBranchDialogMessage.UpdatedDraft({ value }),
							),
						model.validationError !== null
							? h.p
									.attrs({ id: errorId, role: "alert" })
									.class("branch-dialog-error")
									.children(model.validationError)
							: View.text(""),
					),
					model.commandError !== null
						? renderCommandErrorNotice(h, {
								action: "Validate branch name",
								error: model.commandError,
							})
						: View.text(""),
					h.div.class("branch-dialog-actions").children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.on("click", CreateBranchDialogMessage.ClickedCancel())
							.children("Cancel"),
						h.button
							.attr("type", "submit")
							.class("shell-button", "shell-button-primary")
							.disabled(busy || model.validating)
							.attrs(model.validating ? { "aria-busy": "true" } : {})
							.children(
								model.validating ? "Checking\u2026" : "Create and switch",
							),
					),
				),
		);
}

export const CreateBranchDialogNoDeps = Html.component({
	name: "CreateBranchDialog",
	props: Schema.Struct({
		repositoryId: Schema.String,
		commitHash: Schema.String,
		commitSubject: Schema.String,
		initialName: Schema.String,
		initialError: Schema.NullOr(Schema.String),
	}),
	model: CreateBranchDialogModel,
	message: CreateBranchDialogMessage,
	events: CreateBranchDialogEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: ($) =>
		$.set({
			draft: $.props.initialName,
			validationError: $.props.initialError,
			commandError: null,
			validating: false,
			validationGeneration: 0,
		}).run(
			HtmlCommand.Focus.make({ ref: branchNameInputRef }).pipe(Command.asNoop),
		),
	update: {
		UpdatedDraft: ($, { value }) =>
			$.evolve({
				draft: value,
				validationError: null,
				commandError: null,
			}),
		Submitted: ($) => {
			const gate = readOperationGate($.reads.operations, $.props.repositoryId);
			if (gate.busy || $.model.validating) {
				return $.model;
			}
			if ($.model.draft.length === 0) {
				return $.evolve({
					validationError: "Branch name cannot be empty.",
					commandError: null,
				});
			}
			const generation = $.model.validationGeneration + 1;
			return $.evolve({
				validationError: null,
				commandError: null,
				validating: true,
				validationGeneration: generation,
			}).run(
				ValidateNewBranchName.make({
					repositoryId: $.props.repositoryId,
					branchName: $.model.draft,
					generation,
				}),
			);
		},
		SucceededValidate: ($, { result, generation }) => {
			if (generation !== $.model.validationGeneration) {
				return $.model;
			}
			const handled = handleValidationResult(result);
			if (handled.kind === "valid") {
				return $.evolve({ validating: false }).emit(
					CreateBranchDialogEvents.Confirmed({
						branchName: handled.branchName,
						commitHash: $.props.commitHash,
					}),
				);
			}
			return $.evolve({
				validating: false,
				validationError: handled.reason,
			});
		},
		FailedValidate: ($, { error, generation }) =>
			generation === $.model.validationGeneration
				? $.evolve({
						validating: false,
						commandError: error,
					})
				: $.model,
		ClickedCancel: ($) => $.emit(CreateBranchDialogEvents.Closed()),
	},
	view: (h, model) =>
		renderCreateBranchDialogView(
			h,
			h.props,
			model,
			readOperationGate(h.reads.operations, h.props.repositoryId).busy,
		),
});

export const CreateBranchDialog = CreateBranchDialogNoDeps.pipe(
	Component.provide(
		ValidateNewBranchName.layer.pipe(
			Layer.provideMerge(BranchesIpc.layerTauri),
		),
	),
);
