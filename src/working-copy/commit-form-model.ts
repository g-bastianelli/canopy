import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import type {
	AmendContext,
	AmendUnavailableReason,
	CommandError,
	RepositoryOperation,
} from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import { AmendContextSchema, CommitResultSchema } from "./commit-ipc-schemas";

export const CommitFormModel = Schema.Struct({
	summary: Schema.String,
	description: Schema.String,
	amend: Schema.Boolean,
	savedDraftSummary: Schema.String,
	savedDraftDescription: Schema.String,
	loadingAmend: Schema.Boolean,
	amendGeneration: Schema.Finite,
	amendHeadHash: Schema.NullOr(Schema.String),
	amendOnUpstream: Schema.Boolean,
	amendUpstreamName: Schema.NullOr(Schema.String),
	amendError: Schema.NullOr(CommandErrorSchema),
	submitting: Schema.Boolean,
	commitError: Schema.NullOr(CommandErrorSchema),
	commitErrorAction: Schema.NullOr(Schema.String),
});
export type CommitFormModel = typeof CommitFormModel.Type;

export const CommitFormMessage = UiSchema.TaggedEnum({
	UpdatedSummary: { value: Schema.String },
	UpdatedDescription: { value: Schema.String },
	ToggledAmend: {},
	SucceededLoadAmendContext: {
		context: AmendContextSchema,
		generation: Schema.Finite,
	},
	FailedLoadAmendContext: {
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	Submitted: {},
	SucceededCommit: { result: CommitResultSchema },
	FailedCommit: { error: CommandErrorSchema, amend: Schema.Boolean },
	DismissedCommitError: {},
	DismissedAmendError: {},
});
export type CommitFormMessage = typeof CommitFormMessage.Type;

export const CommitFormEvents = UiSchema.TaggedEnum({
	Committed: { hash: Schema.String, amended: Schema.Boolean },
	RequestedReload: {},
});
export type CommitFormEvents = typeof CommitFormEvents.Type;

export function createInitialCommitFormModel(): CommitFormModel {
	return {
		summary: "",
		description: "",
		amend: false,
		savedDraftSummary: "",
		savedDraftDescription: "",
		loadingAmend: false,
		amendGeneration: 0,
		amendHeadHash: null,
		amendOnUpstream: false,
		amendUpstreamName: null,
		amendError: null,
		submitting: false,
		commitError: null,
		commitErrorAction: null,
	};
}

function assertNeverOperation(value: never): never {
	throw new Error(`Unexpected repository operation: ${JSON.stringify(value)}`);
}

function assertNeverAmendReason(value: never): never {
	throw new Error(
		`Unexpected amend unavailable reason: ${JSON.stringify(value)}`,
	);
}

function assertNeverAmendContext(value: never): never {
	throw new Error(`Unexpected amend context: ${JSON.stringify(value)}`);
}

function formatAmendUnavailableReason(reason: AmendUnavailableReason): string {
	switch (reason) {
		case "noCommit": {
			return "Amend is disabled because the repository has no commits yet.";
		}
		case "mergeInProgress": {
			return "Amend is disabled while a merge is in progress.";
		}
		case "rebaseInProgress": {
			return "Amend is disabled while a rebase is in progress.";
		}
		case "cherryPickInProgress": {
			return "Amend is disabled while a cherry-pick is in progress.";
		}
		default: {
			return assertNeverAmendReason(reason);
		}
	}
}

export function resolveAmendDisabledReason(
	headCommitHash: string | null,
	operation: RepositoryOperation,
): string | null {
	switch (operation) {
		case "merge": {
			return formatAmendUnavailableReason("mergeInProgress");
		}
		case "rebase": {
			return formatAmendUnavailableReason("rebaseInProgress");
		}
		case "cherryPick": {
			return formatAmendUnavailableReason("cherryPickInProgress");
		}
		case "none": {
			return headCommitHash === null
				? formatAmendUnavailableReason("noCommit")
				: null;
		}
		default: {
			return assertNeverOperation(operation);
		}
	}
}

export function resolveCommitDisabledReason(args: {
	readonly summary: string;
	readonly stagedCount: number;
	readonly headCommitHash: string | null;
	readonly amend: boolean;
	readonly loadingAmend: boolean;
	readonly amendHeadHash: string | null;
	readonly amendDisabledReason: string | null;
	readonly submitting: boolean;
	readonly busy: boolean;
	readonly runningOperation: string | null;
}): string | null {
	if (args.busy) {
		const op =
			args.runningOperation !== null && args.runningOperation.trim().length > 0
				? args.runningOperation
				: "git operation";
		return `Waiting for ${op} to finish\u2026`;
	}
	if (args.submitting) {
		return args.amend ? "Amending commit\u2026" : "Creating commit\u2026";
	}
	if (args.amend && args.loadingAmend) {
		return "Loading last commit message\u2026";
	}
	if (args.amend && args.amendDisabledReason !== null) {
		return args.amendDisabledReason;
	}
	if (
		args.amend &&
		args.amendHeadHash !== null &&
		args.headCommitHash !== args.amendHeadHash
	) {
		return "Last commit changed. Turn Amend off and back on to review it.";
	}

	const missingSummary = args.summary.trim().length === 0;
	const missingStaged = !args.amend && args.stagedCount === 0;

	if (missingSummary && missingStaged) {
		return "Enter a commit summary and stage at least one change.";
	}
	if (missingSummary) {
		return "Enter a commit summary.";
	}
	if (missingStaged) {
		return "Stage at least one change to commit.";
	}
	return null;
}

export function turnAmendOn(model: CommitFormModel): {
	readonly model: CommitFormModel;
	readonly generation: number;
} {
	const generation = model.amendGeneration + 1;
	return {
		model: {
			...model,
			amend: true,
			savedDraftSummary: model.summary,
			savedDraftDescription: model.description,
			loadingAmend: true,
			amendGeneration: generation,
			amendHeadHash: null,
			amendOnUpstream: false,
			amendUpstreamName: null,
			amendError: null,
			commitError: null,
			commitErrorAction: null,
		},
		generation,
	};
}

export function turnAmendOff(model: CommitFormModel): CommitFormModel {
	return {
		...model,
		summary: model.savedDraftSummary,
		description: model.savedDraftDescription,
		amend: false,
		savedDraftSummary: "",
		savedDraftDescription: "",
		loadingAmend: false,
		amendGeneration: model.amendGeneration + 1,
		amendHeadHash: null,
		amendOnUpstream: false,
		amendUpstreamName: null,
		amendError: null,
		commitError: null,
		commitErrorAction: null,
	};
}

export function applyAmendContextLoaded(
	model: CommitFormModel,
	context: AmendContext,
	generation: number,
): {
	readonly model: CommitFormModel;
	readonly requestReload: boolean;
} {
	if (!model.amend || generation !== model.amendGeneration) {
		return { model, requestReload: false };
	}
	switch (context.kind) {
		case "available": {
			return {
				model: {
					...model,
					summary: context.summary,
					description: context.description,
					loadingAmend: false,
					amendHeadHash: context.headHash,
					amendOnUpstream: context.onUpstream,
					amendUpstreamName: context.upstreamName,
					amendError: null,
				},
				requestReload: false,
			};
		}
		case "unavailable": {
			return {
				model: turnAmendOff(model),
				requestReload: true,
			};
		}
		default: {
			return assertNeverAmendContext(context);
		}
	}
}

export function applyAmendContextFailed(
	model: CommitFormModel,
	error: CommandError,
	generation: number,
): CommitFormModel {
	if (!model.amend || generation !== model.amendGeneration) {
		return model;
	}
	return {
		...turnAmendOff(model),
		amendError: error,
	};
}

export function applyCommitSucceeded(model: CommitFormModel): CommitFormModel {
	return {
		...createInitialCommitFormModel(),
		amendGeneration: model.amendGeneration + 1,
	};
}

export function applyCommitFailed(
	model: CommitFormModel,
	error: CommandError,
	amend: boolean,
): CommitFormModel {
	return {
		...model,
		submitting: false,
		commitError: error,
		commitErrorAction: amend ? "Amend commit" : "Commit",
	};
}
