import { Schema } from "effect";
import type { RebasePlan } from "../ipc/bindings";
import { isRecord } from "../ipc/command-error";

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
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

/** A plain rebase needs confirmation when it drops merges (AC-091), skips patch-equivalent commits, or rewrites pushed commits (AC-061). */
export function rebaseNeedsConfirmation(plan: RebasePlan): boolean {
	return (
		plan.mergeCommitCount > 0 ||
		plan.skippedCommitCount > 0 ||
		plan.upstreamCommitCount > 0
	);
}
