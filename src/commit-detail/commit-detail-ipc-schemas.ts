import { Schema } from "effect";
import type {
	ChangedFile,
	CommitDetail,
	DiffHunk,
	DiffLine,
	DiffLineKind,
	FileChangeStatus,
	FileDiff,
} from "../ipc/bindings";
import { isRecord } from "../ipc/command-error";

function isStringArray(value: unknown): value is Array<string> {
	return (
		Array.isArray(value) && value.every((item) => typeof item === "string")
	);
}

function isStringOrNull(value: unknown): value is string | null {
	return typeof value === "string" || value === null;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isNumberOrNull(value: unknown): value is number | null {
	return value === null || isFiniteNumber(value);
}

function isFileChangeStatus(value: unknown): value is FileChangeStatus {
	return (
		value === "added" ||
		value === "modified" ||
		value === "deleted" ||
		value === "renamed"
	);
}

function isByteArray(value: unknown): value is Array<number> {
	return (
		Array.isArray(value) &&
		value.every(
			(item) =>
				typeof item === "number" &&
				Number.isInteger(item) &&
				item >= 0 &&
				item <= 255,
		)
	);
}

function isByteArrayOrNull(value: unknown): value is Array<number> | null {
	return value === null || isByteArray(value);
}

function isChangedFile(value: unknown): value is ChangedFile {
	return (
		isRecord(value) &&
		typeof value["path"] === "string" &&
		isStringOrNull(value["oldPath"]) &&
		isByteArray(value["pathBytes"]) &&
		isByteArrayOrNull(value["oldPathBytes"]) &&
		isFileChangeStatus(value["status"]) &&
		typeof value["isBinary"] === "boolean" &&
		isNumberOrNull(value["additions"]) &&
		isNumberOrNull(value["deletions"])
	);
}

export const ChangedFileSchema = Schema.declare<ChangedFile>(isChangedFile);

function isCommitDetail(value: unknown): value is CommitDetail {
	return (
		isRecord(value) &&
		typeof value["hash"] === "string" &&
		isStringArray(value["parents"]) &&
		typeof value["authorName"] === "string" &&
		typeof value["authorEmail"] === "string" &&
		isFiniteNumber(value["authorTimestamp"]) &&
		typeof value["message"] === "string" &&
		Array.isArray(value["files"]) &&
		value["files"].every(isChangedFile)
	);
}

export const CommitDetailSchema = Schema.declare<CommitDetail>(isCommitDetail);

function isDiffLineKind(value: unknown): value is DiffLineKind {
	return (
		value === "context" ||
		value === "addition" ||
		value === "deletion" ||
		value === "noNewline"
	);
}

function isDiffLine(value: unknown): value is DiffLine {
	return (
		isRecord(value) &&
		isDiffLineKind(value["kind"]) &&
		isNumberOrNull(value["oldLine"]) &&
		isNumberOrNull(value["newLine"]) &&
		typeof value["text"] === "string"
	);
}

function isDiffHunk(value: unknown): value is DiffHunk {
	return (
		isRecord(value) &&
		typeof value["header"] === "string" &&
		isFiniteNumber(value["oldStart"]) &&
		isFiniteNumber(value["oldCount"]) &&
		isFiniteNumber(value["newStart"]) &&
		isFiniteNumber(value["newCount"]) &&
		Array.isArray(value["lines"]) &&
		value["lines"].every(isDiffLine)
	);
}

function isFileDiff(value: unknown): value is FileDiff {
	return (
		isRecord(value) &&
		typeof value["path"] === "string" &&
		isStringOrNull(value["oldPath"]) &&
		isFileChangeStatus(value["status"]) &&
		typeof value["isBinary"] === "boolean" &&
		isNumberOrNull(value["additions"]) &&
		isNumberOrNull(value["deletions"]) &&
		isStringOrNull(value["oldMode"]) &&
		isStringOrNull(value["newMode"]) &&
		typeof value["isTruncated"] === "boolean" &&
		Array.isArray(value["hunks"]) &&
		value["hunks"].every(isDiffHunk)
	);
}

export const FileDiffSchema = Schema.declare<FileDiff>(isFileDiff);
