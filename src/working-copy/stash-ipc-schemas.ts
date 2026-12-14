import { Schema } from "effect";
import type {
	ApplyStashResult,
	CreateStashResult,
	DropStashResult,
	StashEntry,
} from "../ipc/bindings";
import { isRecord } from "../ipc/command-error";

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function isStashEntry(value: unknown): value is StashEntry {
	return (
		isRecord(value) &&
		typeof value["hash"] === "string" &&
		typeof value["baseCommit"] === "string" &&
		typeof value["message"] === "string" &&
		isFiniteNumber(value["timestamp"]) &&
		(value["selector"] === null || typeof value["selector"] === "string")
	);
}

export const StashEntrySchema = Schema.declare<StashEntry>(isStashEntry);

function isCreateStashResult(value: unknown): value is CreateStashResult {
	if (!isRecord(value)) {
		return false;
	}
	if (value["kind"] === "created") {
		return isStashEntry(value["stash"]);
	}
	return value["kind"] === "nothingToStash";
}

export const CreateStashResultSchema =
	Schema.declare<CreateStashResult>(isCreateStashResult);

function isApplyStashResult(value: unknown): value is ApplyStashResult {
	if (!isRecord(value)) {
		return false;
	}
	if (value["kind"] === "applied") {
		return (
			typeof value["hash"] === "string" && typeof value["dropped"] === "boolean"
		);
	}
	if (value["kind"] === "refusedDirtyWorkingCopy") {
		return (
			isNonNegativeInt(value["changedFileCount"]) &&
			typeof value["reason"] === "string"
		);
	}
	if (value["kind"] === "conflicted") {
		return (
			typeof value["hash"] === "string" &&
			typeof value["message"] === "string" &&
			isNonNegativeInt(value["conflictCount"])
		);
	}
	return value["kind"] === "notFound" && typeof value["hash"] === "string";
}

export const ApplyStashResultSchema =
	Schema.declare<ApplyStashResult>(isApplyStashResult);

function isDropStashResult(value: unknown): value is DropStashResult {
	if (!isRecord(value)) {
		return false;
	}
	if (value["kind"] === "dropped") {
		return (
			typeof value["hash"] === "string" && typeof value["message"] === "string"
		);
	}
	return value["kind"] === "notFound" && typeof value["hash"] === "string";
}

export const DropStashResultSchema =
	Schema.declare<DropStashResult>(isDropStashResult);
