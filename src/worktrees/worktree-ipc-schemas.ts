import { Schema } from "effect";
import type { OpenWorktreeResult, ParadevWorkspace } from "../ipc/bindings";
import { isCommandError, isRecord } from "../ipc/command-error";
import { isTabsSnapshot } from "../ipc/tabs-snapshot";

function isStringOrNull(value: unknown): value is string | null {
	return typeof value === "string" || value === null;
}

export function isParadevWorkspace(value: unknown): value is ParadevWorkspace {
	return (
		isRecord(value) &&
		typeof value["id"] === "string" &&
		typeof value["worktreePath"] === "string" &&
		isStringOrNull(value["branch"]) &&
		isStringOrNull(value["url"])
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
