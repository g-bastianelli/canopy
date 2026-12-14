import { Schema } from "effect";
import type {
	InteractiveRebaseAction,
	InteractiveRebaseCommit,
	InteractiveRebaseEntry,
	InteractiveRebasePlan,
	RebasePlan,
} from "../ipc/bindings";
import { isRecord } from "../ipc/command-error";

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function isInteractiveRebaseAction(
	value: unknown,
): value is InteractiveRebaseAction {
	return (
		value === "pick" ||
		value === "reword" ||
		value === "squash" ||
		value === "fixup" ||
		value === "drop"
	);
}

function isInteractiveRebaseCommit(
	value: unknown,
): value is InteractiveRebaseCommit {
	return (
		isRecord(value) &&
		typeof value["oid"] === "string" &&
		typeof value["shortOid"] === "string" &&
		typeof value["subject"] === "string" &&
		typeof value["message"] === "string" &&
		typeof value["authorName"] === "string"
	);
}

function isInteractiveRebasePlan(
	value: unknown,
): value is InteractiveRebasePlan {
	return (
		isRecord(value) &&
		typeof value["branch"] === "string" &&
		typeof value["branchRef"] === "string" &&
		typeof value["headOid"] === "string" &&
		typeof value["baseOid"] === "string" &&
		typeof value["baseShortOid"] === "string" &&
		typeof value["baseSubject"] === "string" &&
		Array.isArray(value["commits"]) &&
		value["commits"].every(isInteractiveRebaseCommit) &&
		(value["upstream"] === null || typeof value["upstream"] === "string") &&
		isCount(value["upstreamCommitCount"])
	);
}

function isInteractiveRebaseEntry(
	value: unknown,
): value is InteractiveRebaseEntry {
	return (
		isRecord(value) &&
		typeof value["oid"] === "string" &&
		isInteractiveRebaseAction(value["action"]) &&
		(value["message"] === null || typeof value["message"] === "string")
	);
}

function isRebasePlan(value: unknown): value is RebasePlan {
	return (
		isRecord(value) &&
		typeof value["branch"] === "string" &&
		typeof value["branchRef"] === "string" &&
		typeof value["onto"] === "string" &&
		typeof value["ontoRef"] === "string" &&
		typeof value["headOid"] === "string" &&
		typeof value["ontoOid"] === "string" &&
		isCount(value["replayedCommitCount"]) &&
		isCount(value["mergeCommitCount"]) &&
		isCount(value["skippedCommitCount"]) &&
		(value["upstream"] === null || typeof value["upstream"] === "string") &&
		isCount(value["upstreamCommitCount"])
	);
}

export const RebasePlanSchema = Schema.declare<RebasePlan>(isRebasePlan);

export const InteractiveRebaseActionSchema =
	Schema.declare<InteractiveRebaseAction>(isInteractiveRebaseAction);

export const InteractiveRebasePlanSchema =
	Schema.declare<InteractiveRebasePlan>(isInteractiveRebasePlan);

export const InteractiveRebaseEntrySchema =
	Schema.declare<InteractiveRebaseEntry>(isInteractiveRebaseEntry);

/** A plain rebase needs confirmation when it drops merges (AC-091), skips patch-equivalent commits, or rewrites pushed commits (AC-061). */
export function rebaseNeedsConfirmation(plan: RebasePlan): boolean {
	return (
		plan.mergeCommitCount > 0 ||
		plan.skippedCommitCount > 0 ||
		plan.upstreamCommitCount > 0
	);
}
