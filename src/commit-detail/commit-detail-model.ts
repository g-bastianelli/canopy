import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import type {
	ChangedFile,
	CommandError,
	CommitDetail,
	FileDiff,
} from "../ipc/bindings";
import { CommandErrorSchema } from "../ipc/command-error";
import {
	ChangedFileSchema,
	CommitDetailSchema,
	FileDiffSchema,
} from "./commit-detail-ipc-schemas";
import {
	finishReviewRequest,
	initialReview,
	prepareReviewFile,
	Review,
	ReviewWindow,
	reviewFiles,
} from "./diff-review";

const DetailPhase = Schema.Literals(["loading", "ready", "error"]);
const CopyState = Schema.Literals(["idle", "copied", "error"]);

export const CommitDetailModel = Schema.Struct({
	phase: DetailPhase,
	detail: Schema.NullOr(CommitDetailSchema),
	detailError: Schema.NullOr(CommandErrorSchema),
	detailGeneration: Schema.Finite,
	copyState: CopyState,
	copyError: Schema.NullOr(CommandErrorSchema),
	copyGeneration: Schema.Finite,
	review: Review,
	files: reviewFiles(FileDiffSchema),
});
export type CommitDetailModel = typeof CommitDetailModel.Type;

export const CommitDetailMessage = UiSchema.TaggedEnum({
	RequestedRetryDetail: {},
	SucceededLoadDetail: {
		detail: CommitDetailSchema,
		generation: Schema.Finite,
	},
	FailedLoadDetail: {
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	ClickedCopyHash: {},
	SucceededCopyHash: { generation: Schema.Finite },
	FailedCopyHash: { error: CommandErrorSchema, generation: Schema.Finite },
	ClickedParentHash: { hash: Schema.String },
	ClickedClose: {},
	ClickedFile: { file: ChangedFileSchema },
	RequestedRetryFileDiff: { file: ChangedFileSchema },
	ClickedCloseReview: {},
	ReviewClosed: {},
	ToggledFile: { key: Schema.String },
	SucceededLoadFileDiff: {
		diff: FileDiffSchema,
		generation: Schema.Finite,
	},
	FailedLoadFileDiff: {
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	MeasuredReview: { window: ReviewWindow },
});
export type CommitDetailMessage = typeof CommitDetailMessage.Type;

export const CommitDetailEvents = UiSchema.TaggedEnum({
	SelectedParent: { hash: Schema.String },
	RequestedClose: {},
	RequestedReview: {},
	RequestedCloseReview: {},
});
export type CommitDetailEvents = typeof CommitDetailEvents.Type;

export function createInitialCommitDetailModel(): CommitDetailModel {
	return {
		phase: "loading",
		detail: null,
		detailError: null,
		detailGeneration: 1,
		copyState: "idle",
		copyError: null,
		copyGeneration: 0,
		review: initialReview(),
		files: {},
	};
}

export function changedFileKey(file: ChangedFile): string {
	return JSON.stringify([file.status, file.oldPathBytes, file.pathBytes]);
}

function isStructuredBodyLine(line: string): boolean {
	const trimmed = line.trim();
	return (
		trimmed.length === 0 ||
		/^\s/u.test(line) ||
		line.startsWith(">") ||
		/^#{1,6}(\s|$)/u.test(trimmed) ||
		line.startsWith("|") ||
		/^([-*=])\1{2,}$/u.test(trimmed) ||
		/^([-*+]|\d+[.)])\s/u.test(line) ||
		/^[A-Za-z0-9-]+:\s/u.test(line)
	);
}

function matchFenceDelimiter(
	line: string,
): { readonly char: "`" | "~"; readonly length: number } | null {
	const match = /^(`{3,}|~{3,})/u.exec(line.trimStart());
	if (match?.[1] === undefined) {
		return null;
	}
	const token = match[1];
	return {
		char: token[0] === "~" ? "~" : "`",
		length: token.length,
	};
}

/**
 * Reflows 72-column hard-wrapped git prose paragraphs while preserving blank
 * lines, short intentional breaks, lists, quotes, headings, indented code,
 * fenced blocks (``` or ~~~), and commit trailers.
 */
export function reflowCommitBody(raw: string): string {
	const lines = raw.split("\n");
	const output: Array<string> = [];
	let activeFence: {
		readonly char: "`" | "~";
		readonly length: number;
	} | null = null;
	let previousRawLineLength = 0;

	for (const line of lines) {
		const fence = matchFenceDelimiter(line);
		if (fence !== null) {
			if (activeFence === null) {
				activeFence = fence;
			} else if (
				fence.char === activeFence.char &&
				fence.length >= activeFence.length &&
				line.trimStart().slice(fence.length).trim().length === 0
			) {
				activeFence = null;
			}
			output.push(line);
			previousRawLineLength = 0;
			continue;
		}
		if (activeFence !== null || isStructuredBodyLine(line)) {
			output.push(line);
			previousRawLineLength = 0;
			continue;
		}
		const trimmed = line.trim();
		const lastLine = output.at(-1);
		if (previousRawLineLength >= 48 && lastLine !== undefined) {
			output[output.length - 1] = `${lastLine} ${trimmed}`;
		} else {
			output.push(trimmed);
		}
		previousRawLineLength = trimmed.length;
	}

	return output.join("\n");
}

export function splitCommitMessage(message: string): {
	readonly subject: string;
	readonly body: string | null;
} {
	const normalized = message.replaceAll("\r\n", "\n").trimEnd();
	const newlineIndex = normalized.indexOf("\n");
	if (newlineIndex === -1) {
		return {
			subject: normalized.length > 0 ? normalized : "(no commit message)",
			body: null,
		};
	}
	const subject = normalized.slice(0, newlineIndex).trim();
	const rest = normalized.slice(newlineIndex + 1).replace(/^\n+/u, "");
	return {
		subject: subject.length > 0 ? subject : "(no commit message)",
		body: rest.length > 0 ? reflowCommitBody(rest) : null,
	};
}

function padTwo(value: number): string {
	return String(value).padStart(2, "0");
}

function toValidDate(timestampSeconds: number): Date | null {
	if (!Number.isFinite(timestampSeconds)) {
		return null;
	}
	const date = new Date(timestampSeconds * 1000);
	return Number.isNaN(date.getTime()) ? null : date;
}

export function formatCommitIsoDate(timestampSeconds: number): string | null {
	const date = toValidDate(timestampSeconds);
	return date === null ? null : date.toISOString();
}

export function formatCommitDateFull(timestampSeconds: number): string {
	const date = toValidDate(timestampSeconds);
	if (date === null) {
		return "Unknown date";
	}
	const year = date.getFullYear();
	const month = padTwo(date.getMonth() + 1);
	const day = padTwo(date.getDate());
	const hours = padTwo(date.getHours());
	const minutes = padTwo(date.getMinutes());
	const seconds = padTwo(date.getSeconds());
	return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

export function applyDetailLoaded(
	model: CommitDetailModel,
	detail: CommitDetail,
	generation: number,
): CommitDetailModel {
	if (generation !== model.detailGeneration) {
		return model;
	}
	return {
		...model,
		phase: "ready",
		review: { ...model.review, revision: model.review.revision + 1 },
		detail,
		detailError: null,
	};
}

export function applyDetailFailure(
	model: CommitDetailModel,
	error: CommandError,
	generation: number,
): CommitDetailModel {
	if (generation !== model.detailGeneration) {
		return model;
	}
	return {
		...model,
		phase: "error",
		detailError: error,
	};
}

export function completeCommitDiff(
	model: CommitDetailModel,
	generation: number,
	result: { diff: FileDiff } | { error: CommandError },
): CommitDetailModel {
	const { review } = model;
	if (generation !== review.generation || review.loadingKey === null)
		return model;
	const { review: completed, visible } = finishReviewRequest(review);
	if (!visible) return { ...model, review: completed };
	return {
		...model,
		review: completed,
		files: {
			...model.files,
			[review.loadingKey]:
				"error" in result
					? { ...result, version: 0 }
					: prepareReviewFile(result.diff, 0),
		},
	};
}
