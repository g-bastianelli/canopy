import { Schema } from "effect";
import type {
	DiscardUnstagedResult,
	RepositoryOperation,
	WorkingCopyChangeType,
	WorkingCopyEntry,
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

function isWorkingCopyStatus(value: unknown): value is WorkingCopyStatus {
	return (
		isRecord(value) &&
		Array.isArray(value["entries"]) &&
		value["entries"].every(isWorkingCopyEntry) &&
		isNonNegativeInt(value["changedFileCount"]) &&
		isRepositoryOperation(value["operation"])
	);
}

export const RepositoryOperationSchema = Schema.declare<RepositoryOperation>(
	isRepositoryOperation,
);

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
