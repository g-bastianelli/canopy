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

function isSummaryRecord(
	value: unknown,
): value is Record<string, PullRequestSummary> {
	if (!isRecord(value) || Array.isArray(value)) {
		return false;
	}
	return Object.values(value).every((entry) => isPullRequestSummary(entry));
}

function isBadgeRecord(
	value: unknown,
): value is Record<string, BranchPullRequestBadge> {
	if (!isRecord(value) || Array.isArray(value)) {
		return false;
	}
	return Object.values(value).every((entry) => isBranchPullRequestBadge(entry));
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
				isSummaryRecord(value["byBranch"]) &&
				isBadgeRecord(value["badgesByRef"])
			);
		}
		default: {
			return false;
		}
	}
}

export const PullRequestLookupResultSchema =
	Schema.declare<PullRequestLookupResult>(isPullRequestLookupResult);
