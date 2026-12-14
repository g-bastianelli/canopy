import { Option, Schema } from "effect";
import { FileDiffSchema } from "../commit-detail";
import type {
	DiffLineRef,
	DiscardUnstagedResult,
	RepositoryOperation,
	StashApplyState,
	WorkingCopyChangeType,
	WorkingCopyEntry,
	WorkingCopyFileDiff,
	WorkingCopySide,
	WorkingCopyStatus,
} from "../ipc/bindings";
import { isRecord } from "../ipc/command-error";

function isStringOrNull(value: unknown): value is string | null {
	return typeof value === "string" || value === null;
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

function isNonNegativeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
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
		isStringOrNull(value["oldPath"]) &&
		isByteArray(value["pathBytes"]) &&
		isByteArrayOrNull(value["oldPathBytes"]) &&
		isWorkingCopyChangeType(value["changeType"]) &&
		isWorkingCopySide(value["side"]) &&
		typeof value["conflicted"] === "boolean"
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

function isStashApplyState(value: unknown): value is StashApplyState {
	return (
		isRecord(value) &&
		typeof value["stashHash"] === "string" &&
		typeof value["stashMessage"] === "string"
	);
}

function isWorkingCopyStatus(value: unknown): value is WorkingCopyStatus {
	return (
		isRecord(value) &&
		Array.isArray(value["entries"]) &&
		value["entries"].every(isWorkingCopyEntry) &&
		isNonNegativeInt(value["changedFileCount"]) &&
		isRepositoryOperation(value["operation"]) &&
		typeof value["canSkipOperation"] === "boolean" &&
		(value["operationIdentity"] === null ||
			typeof value["operationIdentity"] === "string") &&
		(!("stashApply" in value) || isStashApplyState(value["stashApply"]))
	);
}

export const StashApplyStateSchema =
	Schema.declare<StashApplyState>(isStashApplyState);

export const RepositoryOperationSchema = Schema.declare<RepositoryOperation>(
	isRepositoryOperation,
);

function isDiffLineRef(value: unknown): value is DiffLineRef {
	return (
		isRecord(value) &&
		isNonNegativeInt(value["hunkIndex"]) &&
		isNonNegativeInt(value["lineIndex"])
	);
}

function isWorkingCopyFileDiff(value: unknown): value is WorkingCopyFileDiff {
	return (
		isRecord(value) &&
		isWorkingCopySide(value["side"]) &&
		Option.isSome(Schema.decodeUnknownOption(FileDiffSchema)(value["diff"])) &&
		typeof value["isUntracked"] === "boolean" &&
		typeof value["isConflicted"] === "boolean" &&
		typeof value["canStageLines"] === "boolean" &&
		typeof value["diffFingerprint"] === "string"
	);
}

export const WorkingCopySideSchema =
	Schema.declare<WorkingCopySide>(isWorkingCopySide);

export const WorkingCopyStatusSchema =
	Schema.declare<WorkingCopyStatus>(isWorkingCopyStatus);

function isDiscardUnstagedResult(
	value: unknown,
): value is DiscardUnstagedResult {
	return (
		isRecord(value) &&
		isNonNegativeInt(value["restoredTrackedCount"]) &&
		isNonNegativeInt(value["deletedUntrackedCount"]) &&
		isNonNegativeInt(value["skippedConflictedCount"])
	);
}

export const DiscardUnstagedResultSchema =
	Schema.declare<DiscardUnstagedResult>(isDiscardUnstagedResult);

export const DiffLineRefSchema = Schema.declare<DiffLineRef>(isDiffLineRef);

export const WorkingCopyFileDiffSchema = Schema.declare<WorkingCopyFileDiff>(
	isWorkingCopyFileDiff,
);
