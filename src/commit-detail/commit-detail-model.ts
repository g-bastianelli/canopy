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
	DEFAULT_DIFF_VIEWPORT_HEIGHT,
	DiffRowSchema,
	flattenDiffRows,
} from "./diff-view";

const DetailPhase = Schema.Literals(["loading", "ready", "error"]);
const CopyState = Schema.Literals(["idle", "copied", "error"]);
const DiffPhase = Schema.Literals(["idle", "loading", "ready", "error"]);

export const CommitDetailModel = Schema.Struct({
	phase: DetailPhase,
	detail: Schema.NullOr(CommitDetailSchema),
	detailError: Schema.NullOr(CommandErrorSchema),
	detailGeneration: Schema.Finite,
	copyState: CopyState,
	copyError: Schema.NullOr(CommandErrorSchema),
	copyGeneration: Schema.Finite,
	selectedFile: Schema.NullOr(ChangedFileSchema),
	diffPhase: DiffPhase,
	diff: Schema.NullOr(FileDiffSchema),
	diffRows: Schema.Array(DiffRowSchema),
	diffError: Schema.NullOr(CommandErrorSchema),
	diffGeneration: Schema.Finite,
	diffScrollTop: Schema.Finite,
	diffViewportHeight: Schema.Finite,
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
	RequestedRetryFileDiff: {},
	SucceededLoadFileDiff: {
		diff: FileDiffSchema,
		generation: Schema.Finite,
	},
	FailedLoadFileDiff: {
		error: CommandErrorSchema,
		generation: Schema.Finite,
	},
	ScrolledDiff: { top: Schema.Finite },
	ResizedDiffViewport: { height: Schema.Finite },
});
export type CommitDetailMessage = typeof CommitDetailMessage.Type;

export const CommitDetailEvents = UiSchema.TaggedEnum({
	SelectedParent: { hash: Schema.String },
	RequestedClose: {},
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
		selectedFile: null,
		diffPhase: "idle",
		diff: null,
		diffRows: [],
		diffError: null,
		diffGeneration: 0,
		diffScrollTop: 0,
		diffViewportHeight: DEFAULT_DIFF_VIEWPORT_HEIGHT,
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

export function beginFileDiffLoad(
	model: CommitDetailModel,
	file: ChangedFile,
): { readonly model: CommitDetailModel; readonly generation: number } {
	const generation = model.diffGeneration + 1;
	return {
		model: {
			...model,
			selectedFile: file,
			diffPhase: "loading",
			diff: null,
			diffRows: [],
			diffError: null,
			diffGeneration: generation,
			diffScrollTop: 0,
		},
		generation,
	};
}

export function applyFileDiffLoaded(
	model: CommitDetailModel,
	diff: FileDiff,
	generation: number,
): CommitDetailModel {
	if (generation !== model.diffGeneration) {
		return model;
	}
	return {
		...model,
		diffPhase: "ready",
		diff,
		diffRows: flattenDiffRows(diff),
		diffError: null,
		diffScrollTop: 0,
	};
}

export function applyFileDiffFailure(
	model: CommitDetailModel,
	error: CommandError,
	generation: number,
): CommitDetailModel {
	if (generation !== model.diffGeneration) {
		return model;
	}
	return {
		...model,
		diffPhase: "error",
		diff: null,
		diffRows: [],
		diffError: error,
	};
}
