import { Schema } from "effect";
import type {
	ConflictFile,
	ConflictFileContent,
	ConflictLineEnding,
	ConflictSegment,
	ConflictSegmentKind,
	ConflictSideLabels,
	ConflictWholeFileReason,
	RepositoryOperation,
	ResolveConflictResult,
	WorkingCopyChangeType,
	WorkingCopyEntry,
	WorkingCopySide,
} from "../ipc/bindings";
import { isRecord } from "../ipc/command-error";

function isNonNegativeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonNegativeIntOrNull(value: unknown): value is number | null {
	return value === null || isNonNegativeInt(value);
}

function isStringOrNull(value: unknown): value is string | null {
	return value === null || typeof value === "string";
}

function isStringArray(value: unknown): value is Array<string> {
	return (
		Array.isArray(value) && value.every((item) => typeof item === "string")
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

function isRepositoryOperation(value: unknown): value is RepositoryOperation {
	return (
		value === "none" ||
		value === "merge" ||
		value === "rebase" ||
		value === "cherryPick"
	);
}

function isConflictSideLabels(value: unknown): value is ConflictSideLabels {
	return (
		isRecord(value) &&
		typeof value["currentLabel"] === "string" &&
		typeof value["incomingLabel"] === "string"
	);
}

function isConflictSegmentKind(value: unknown): value is ConflictSegmentKind {
	return (
		value === "unchanged" ||
		value === "autoMergedCurrent" ||
		value === "autoMergedIncoming" ||
		value === "autoMergedBoth" ||
		value === "conflict"
	);
}

function isConflictSegment(value: unknown): value is ConflictSegment {
	return (
		isRecord(value) &&
		isConflictSegmentKind(value["kind"]) &&
		isNonNegativeIntOrNull(value["blockIndex"]) &&
		isNonNegativeInt(value["currentStartLine"]) &&
		isStringArray(value["currentLines"]) &&
		isStringArray(value["currentLineEndings"]) &&
		isNonNegativeInt(value["incomingStartLine"]) &&
		isStringArray(value["incomingLines"]) &&
		isStringArray(value["incomingLineEndings"]) &&
		isStringArray(value["resultLines"]) &&
		isStringArray(value["resultLineEndings"])
	);
}

function isConflictLineEnding(value: unknown): value is ConflictLineEnding {
	return value === "lf" || value === "crlf";
}

function isConflictWholeFileReason(
	value: unknown,
): value is ConflictWholeFileReason {
	return (
		value === "binary" ||
		value === "nonUtf8" ||
		value === "unsupportedFilter" ||
		value === "gitlink" ||
		value === "specialMode" ||
		value === "tooLarge"
	);
}

function isConflictFileContent(value: unknown): value is ConflictFileContent {
	if (!isRecord(value) || typeof value["kind"] !== "string") {
		return false;
	}
	switch (value["kind"]) {
		case "text": {
			return (
				Array.isArray(value["segments"]) &&
				value["segments"].every(isConflictSegment) &&
				isNonNegativeInt(value["conflictCount"]) &&
				isConflictLineEnding(value["lineEnding"])
			);
		}
		case "wholeFile": {
			return (
				isConflictWholeFileReason(value["reason"]) &&
				isNonNegativeIntOrNull(value["currentSize"]) &&
				isNonNegativeIntOrNull(value["incomingSize"]) &&
				isStringOrNull(value["currentDetail"]) &&
				isStringOrNull(value["incomingDetail"])
			);
		}
		case "deletedOnOneSide": {
			return (
				typeof value["currentPresent"] === "boolean" &&
				typeof value["incomingPresent"] === "boolean" &&
				typeof value["currentIsBinary"] === "boolean" &&
				typeof value["incomingIsBinary"] === "boolean" &&
				isNonNegativeIntOrNull(value["currentSize"]) &&
				isNonNegativeIntOrNull(value["incomingSize"]) &&
				isStringOrNull(value["currentDetail"]) &&
				isStringOrNull(value["incomingDetail"])
			);
		}
		default: {
			return false;
		}
	}
}

function isConflictFile(value: unknown): value is ConflictFile {
	return (
		isRecord(value) &&
		typeof value["path"] === "string" &&
		isByteArray(value["pathBytes"]) &&
		typeof value["version"] === "string" &&
		isRepositoryOperation(value["operation"]) &&
		isConflictSideLabels(value["labels"]) &&
		isConflictFileContent(value["content"])
	);
}

function isResolveConflictResult(
	value: unknown,
): value is ResolveConflictResult {
	return (
		isRecord(value) &&
		typeof value["path"] === "string" &&
		isNonNegativeInt(value["remainingConflictCount"])
	);
}

function isWorkingCopySide(value: unknown): value is WorkingCopySide {
	return value === "staged" || value === "unstaged";
}

function isWorkingCopyChangeType(
	value: unknown,
): value is WorkingCopyChangeType {
	return (
		value === "added" ||
		value === "modified" ||
		value === "deleted" ||
		value === "renamed" ||
		value === "copied" ||
		value === "typeChanged" ||
		value === "untracked" ||
		value === "conflicted"
	);
}

function isWorkingCopyEntry(value: unknown): value is WorkingCopyEntry {
	return (
		isRecord(value) &&
		typeof value["path"] === "string" &&
		(value["oldPath"] === null || typeof value["oldPath"] === "string") &&
		isByteArray(value["pathBytes"]) &&
		(value["oldPathBytes"] === null || isByteArray(value["oldPathBytes"])) &&
		isWorkingCopyChangeType(value["changeType"]) &&
		isWorkingCopySide(value["side"]) &&
		typeof value["conflicted"] === "boolean"
	);
}

export const ConflictFileSchema = Schema.declare<ConflictFile>(isConflictFile);

export const ResolveConflictResultSchema =
	Schema.declare<ResolveConflictResult>(isResolveConflictResult);

export const ConflictedWorkingCopyEntrySchema =
	Schema.declare<WorkingCopyEntry>(isWorkingCopyEntry);
