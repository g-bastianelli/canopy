import { Schema } from "effect";
import type {
	AmendContext,
	AmendUnavailableReason,
	CommitResult,
} from "../ipc/bindings";
import { isRecord } from "../ipc/command-error";

function isStringOrNull(value: unknown): value is string | null {
	return typeof value === "string" || value === null;
}

function isAmendUnavailableReason(
	value: unknown,
): value is AmendUnavailableReason {
	return (
		value === "noCommit" ||
		value === "mergeInProgress" ||
		value === "rebaseInProgress" ||
		value === "cherryPickInProgress"
	);
}

function isAmendContext(value: unknown): value is AmendContext {
	if (!isRecord(value)) {
		return false;
	}
	if (value["kind"] === "available") {
		return (
			typeof value["headHash"] === "string" &&
			typeof value["summary"] === "string" &&
			typeof value["description"] === "string" &&
			typeof value["onUpstream"] === "boolean" &&
			isStringOrNull(value["upstreamName"])
		);
	}
	return (
		value["kind"] === "unavailable" && isAmendUnavailableReason(value["reason"])
	);
}

function isCommitResult(value: unknown): value is CommitResult {
	return (
		isRecord(value) &&
		typeof value["hash"] === "string" &&
		typeof value["amended"] === "boolean"
	);
}

export const AmendContextSchema = Schema.declare<AmendContext>(isAmendContext);
export const CommitResultSchema = Schema.declare<CommitResult>(isCommitResult);
