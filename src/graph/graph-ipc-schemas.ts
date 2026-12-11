import { Schema } from "effect";
import type {
	BranchUpstream,
	GraphCommit,
	GraphSnapshot,
	HeadState,
	HistoryPage,
	LocalBranchRef,
	RemoteBranchRef,
	RepositoryChangedEvent,
	RepositoryRefs,
	TagRef,
	WorktreeInfo,
} from "../ipc/bindings";
import { isRecord } from "../ipc/command-error";
import { isStashEntry } from "../working-copy";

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

function isGraphCommit(value: unknown): value is GraphCommit {
	return (
		isRecord(value) &&
		typeof value["hash"] === "string" &&
		isStringArray(value["parents"]) &&
		typeof value["authorName"] === "string" &&
		typeof value["authorEmail"] === "string" &&
		isFiniteNumber(value["authorTimestamp"]) &&
		typeof value["subject"] === "string"
	);
}

function isHistoryPage(value: unknown): value is HistoryPage {
	return (
		isRecord(value) &&
		Array.isArray(value["commits"]) &&
		value["commits"].every(isGraphCommit) &&
		isFiniteNumber(value["offset"]) &&
		isFiniteNumber(value["pageSize"]) &&
		typeof value["hasMore"] === "boolean" &&
		(value["nextOffset"] === null || isFiniteNumber(value["nextOffset"]))
	);
}

export const HistoryPageSchema = Schema.declare<HistoryPage>(isHistoryPage);

function isBranchUpstream(value: unknown): value is BranchUpstream {
	return (
		isRecord(value) &&
		typeof value["refName"] === "string" &&
		typeof value["shortName"] === "string" &&
		isStringOrNull(value["remoteName"]) &&
		isStringOrNull(value["remoteRef"])
	);
}

function isLocalBranchRef(value: unknown): value is LocalBranchRef {
	return (
		isRecord(value) &&
		typeof value["name"] === "string" &&
		typeof value["refName"] === "string" &&
		typeof value["target"] === "string" &&
		(value["upstream"] === null || isBranchUpstream(value["upstream"])) &&
		typeof value["isLossyName"] === "boolean"
	);
}

function isRemoteBranchRef(value: unknown): value is RemoteBranchRef {
	return (
		isRecord(value) &&
		typeof value["name"] === "string" &&
		typeof value["refName"] === "string" &&
		typeof value["remote"] === "string" &&
		typeof value["branch"] === "string" &&
		typeof value["target"] === "string" &&
		typeof value["isDefault"] === "boolean" &&
		typeof value["isLossyName"] === "boolean"
	);
}

function isTagRef(value: unknown): value is TagRef {
	return (
		isRecord(value) &&
		typeof value["name"] === "string" &&
		typeof value["refName"] === "string" &&
		typeof value["target"] === "string" &&
		typeof value["isAnnotated"] === "boolean"
	);
}

function isHeadState(value: unknown): value is HeadState {
	if (!isRecord(value)) {
		return false;
	}
	if (value["kind"] === "branch") {
		return (
			typeof value["name"] === "string" &&
			typeof value["refName"] === "string" &&
			typeof value["commit"] === "string" &&
			typeof value["isLossyName"] === "boolean"
		);
	}
	if (value["kind"] === "detached") {
		return typeof value["commit"] === "string";
	}
	return (
		value["kind"] === "unborn" &&
		typeof value["name"] === "string" &&
		typeof value["refName"] === "string"
	);
}

function isRepositoryRefs(value: unknown): value is RepositoryRefs {
	return (
		isRecord(value) &&
		isHeadState(value["head"]) &&
		Array.isArray(value["localBranches"]) &&
		value["localBranches"].every(isLocalBranchRef) &&
		Array.isArray(value["remoteBranches"]) &&
		value["remoteBranches"].every(isRemoteBranchRef) &&
		Array.isArray(value["tags"]) &&
		value["tags"].every(isTagRef)
	);
}

function isWorktreeInfo(value: unknown): value is WorktreeInfo {
	return (
		isRecord(value) &&
		isStringOrNull(value["path"]) &&
		typeof value["name"] === "string" &&
		isStringOrNull(value["head"]) &&
		isStringOrNull(value["branch"]) &&
		isStringOrNull(value["branchRef"]) &&
		typeof value["isDetached"] === "boolean" &&
		typeof value["isBare"] === "boolean" &&
		typeof value["isLocked"] === "boolean" &&
		isStringOrNull(value["lockReason"]) &&
		typeof value["isMissing"] === "boolean" &&
		isStringOrNull(value["missingReason"]) &&
		typeof value["isCurrent"] === "boolean"
	);
}

function isGraphSnapshot(value: unknown): value is GraphSnapshot {
	return (
		isRecord(value) &&
		isRepositoryRefs(value["refs"]) &&
		Array.isArray(value["worktrees"]) &&
		value["worktrees"].every(isWorktreeInfo) &&
		Array.isArray(value["stashes"]) &&
		value["stashes"].every(isStashEntry) &&
		isHistoryPage(value["history"])
	);
}

export const GraphSnapshotSchema =
	Schema.declare<GraphSnapshot>(isGraphSnapshot);

export function isRepositoryChangedEvent(
	value: unknown,
): value is RepositoryChangedEvent {
	return isRecord(value) && typeof value["repositoryId"] === "string";
}
