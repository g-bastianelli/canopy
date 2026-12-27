import { Schema } from "effect";
import type {
	BranchPullRequestBadge,
	PullRequestLookupResult,
	PullRequestState,
	PullRequestSummary,
	PullRequestUnavailableReason,
} from "../ipc/bindings";
import {
	CommandErrorSchema,
	isRecord,
	toCommandError,
} from "../ipc/command-error";

export { CommandErrorSchema, toCommandError };

export function isPullRequestState(value: unknown): value is PullRequestState {
	return (
		value === "open" ||
		value === "draft" ||
		value === "merged" ||
		value === "closed"
	);
}

function isPullRequestSummary(value: unknown): value is PullRequestSummary {
	return (
		isRecord(value) &&
		typeof value["number"] === "number" &&
		Number.isFinite(value["number"]) &&
		isPullRequestState(value["state"]) &&
		typeof value["headRefOid"] === "string" &&
		typeof value["updatedAt"] === "string" &&
		typeof value["url"] === "string"
	);
}

function isBranchPullRequestBadge(
	value: unknown,
): value is BranchPullRequestBadge {
	return (
		isRecord(value) &&
		typeof value["number"] === "number" &&
		Number.isFinite(value["number"]) &&
		isPullRequestState(value["state"]) &&
		typeof value["headRefOid"] === "string" &&
		typeof value["updatedAt"] === "string" &&
		typeof value["url"] === "string" &&
		typeof value["evaluatedTip"] === "string" &&
		typeof value["canOfferCleanup"] === "boolean"
	);
}

function isPullRequestUnavailableReason(
	value: unknown,
): value is PullRequestUnavailableReason {
	return (
		value === "ghMissing" || value === "ghLoggedOut" || value === "ghFailed"
	);
}

function isRecordOf<T>(
	value: unknown,
	isEntry: (entry: unknown) => entry is T,
): value is Record<string, T> {
	return (
		isRecord(value) &&
		!Array.isArray(value) &&
		Object.values(value).every((entry) => isEntry(entry))
	);
}

// The CSP `img-src` allows exactly these hosts.
const AVATAR_URL_PREFIXES = [
	"https://avatars.githubusercontent.com/",
	"https://gravatar.com/avatar/",
];

function isAvatarUrl(value: unknown): value is string {
	return (
		typeof value === "string" &&
		AVATAR_URL_PREFIXES.some((prefix) => value.startsWith(prefix))
	);
}

function isPullRequestLookupResult(
	value: unknown,
): value is PullRequestLookupResult {
	if (!isRecord(value) || typeof value["status"] !== "string") {
		return false;
	}
	switch (value["status"]) {
		case "noGitHubRemote": {
			return true;
		}
		case "unavailable": {
			return (
				isPullRequestUnavailableReason(value["reason"]) &&
				typeof value["message"] === "string" &&
				typeof value["fixCommand"] === "string" &&
				(value["details"] === null || typeof value["details"] === "string")
			);
		}
		case "ready": {
			return (
				typeof value["remoteName"] === "string" &&
				typeof value["owner"] === "string" &&
				typeof value["repo"] === "string" &&
				isRecordOf(value["byBranch"], isPullRequestSummary) &&
				isRecordOf(value["badgesByRef"], isBranchPullRequestBadge) &&
				isRecordOf(value["avatarsByEmail"], isAvatarUrl)
			);
		}
		default: {
			return false;
		}
	}
}

export const PullRequestLookupResultSchema =
	Schema.declare<PullRequestLookupResult>(isPullRequestLookupResult);
