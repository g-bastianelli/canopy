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
		typeof value["onto"] === "string" &&
		typeof value["ontoRef"] === "string" &&
		typeof value["headOid"] === "string" &&
		typeof value["ontoOid"] === "string" &&
		isCount(value["replayedCommitCount"]) &&
		isCount(value["mergeCommitCount"]) &&
		(value["upstream"] === null || typeof value["upstream"] === "string") &&
		isCount(value["upstreamCommitCount"])
	);
}

export const RebasePlanSchema = Schema.declare<RebasePlan>(isRebasePlan);

/** A plain rebase needs a confirmation when it drops merge commits (AC-091) or rewrites pushed commits (AC-061). */
export function rebaseNeedsConfirmation(plan: RebasePlan): boolean {
	return plan.mergeCommitCount > 0 || plan.upstreamCommitCount > 0;
}
