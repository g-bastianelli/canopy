import { Schema } from "effect";
import type {
	OpenWorktreeResult,
	ParadevWorkspace,
	TabEntry,
	TabsSnapshot,
} from "../ipc/bindings";
import { isCommandError, isRecord } from "../ipc/command-error";

function isStringOrNull(value: unknown): value is string | null {
	return typeof value === "string" || value === null;
}

function isParadevWorkspace(value: unknown): value is ParadevWorkspace {
	return (
		isRecord(value) &&
		typeof value["id"] === "string" &&
		typeof value["worktreePath"] === "string" &&
		isStringOrNull(value["branch"]) &&
		isStringOrNull(value["url"])
	);
}

function isTabEntry(value: unknown): value is TabEntry {
	if (!isRecord(value) || typeof value["id"] !== "string") {
		return false;
	}
	if (value["status"] === "open") {
		const repo = value["repository"];
		return (
			isRecord(repo) &&
			typeof repo["id"] === "string" &&
			typeof repo["name"] === "string"
		);
	}
	return (
		value["status"] === "notFound" &&
		typeof value["name"] === "string" &&
		typeof value["path"] === "string" &&
		typeof value["reason"] === "string"
	);
}

function isTabsSnapshot(value: unknown): value is TabsSnapshot {
	return (
		isRecord(value) &&
		Array.isArray(value["tabs"]) &&
		value["tabs"].every(isTabEntry) &&
		(value["activeTabId"] === null ||
			typeof value["activeTabId"] === "string") &&
		typeof value["revision"] === "number" &&
		Number.isFinite(value["revision"])
	);
}

function isOpenWorktreeResult(value: unknown): value is OpenWorktreeResult {
	if (!isRecord(value)) {
		return false;
	}
	if (value["kind"] === "openedInParadev") {
		return isParadevWorkspace(value["workspace"]);
	}
	if (value["kind"] === "openedInCanopyTab") {
		return (
			isTabsSnapshot(value["snapshot"]) &&
			(value["paradevError"] === null || isCommandError(value["paradevError"]))
		);
	}
	return (
		value["kind"] === "missing" &&
		typeof value["name"] === "string" &&
		typeof value["path"] === "string" &&
		isStringOrNull(value["reason"])
	);
}

export const OpenWorktreeResultSchema =
	Schema.declare<OpenWorktreeResult>(isOpenWorktreeResult);
