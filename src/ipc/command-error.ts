import { Schema } from "effect";
import type { CommandError, FailureClass } from "./bindings";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isDivergentPullFailure(value: Record<string, unknown>): boolean {
	return (
		typeof value["branch"] === "string" &&
		typeof value["branchIdentity"] === "string" &&
		typeof value["upstream"] === "string" &&
		typeof value["upstreamIdentity"] === "string" &&
		isFiniteNumber(value["ahead"]) &&
		isFiniteNumber(value["behind"])
	);
}

function isPushRejectedFailure(value: Record<string, unknown>): boolean {
	return (
		typeof value["branch"] === "string" &&
		typeof value["branchIdentity"] === "string" &&
		typeof value["expectedLocalOid"] === "string" &&
		typeof value["remote"] === "string" &&
		typeof value["remoteIdentity"] === "string" &&
		typeof value["expectedPushEndpointIdentity"] === "string" &&
		typeof value["upstream"] === "string" &&
		(value["upstreamIdentity"] === null ||
			typeof value["upstreamIdentity"] === "string") &&
		typeof value["dstRefIdentity"] === "string" &&
		typeof value["expectedRemoteOid"] === "string" &&
		isFiniteNumber(value["ahead"]) &&
		isFiniteNumber(value["behind"]) &&
		typeof value["canPull"] === "boolean" &&
		typeof value["canForceWithLease"] === "boolean" &&
		typeof value["setUpstream"] === "boolean"
	);
}

function isFailureClass(value: unknown): value is FailureClass {
	if (!isRecord(value) || typeof value["kind"] !== "string") {
		return false;
	}
	switch (value["kind"]) {
		case "Other":
		case "CheckoutBlockedByLocalChanges": {
			return true;
		}
		case "IndexLocked": {
			return typeof value["lockPath"] === "string";
		}
		case "DivergentPullWithoutStrategy": {
			return isDivergentPullFailure(value);
		}
		case "PushRejected": {
			return isPushRejectedFailure(value);
		}
		default: {
			return false;
		}
	}
}

export function isCommandError(value: unknown): value is CommandError {
	return (
		isRecord(value) &&
		typeof value["message"] === "string" &&
		typeof value["output"] === "string" &&
		(value["command"] === null || typeof value["command"] === "string") &&
		(value["exitCode"] === null || typeof value["exitCode"] === "number") &&
		isFailureClass(value["failureClass"])
	);
}

export const CommandErrorSchema = Schema.declare<CommandError>(isCommandError);

function extractRawMessage(value: unknown): string | null {
	const raw =
		typeof value === "string"
			? value
			: value instanceof Error
				? value.message
				: isRecord(value)
					? value["message"]
					: null;
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	return trimmed.length > 0 ? trimmed : null;
}

export function toCommandError(
	error: unknown,
	fallbackMessage: string,
): CommandError {
	if (isCommandError(error)) {
		return error;
	}
	const message = extractRawMessage(error) ?? fallbackMessage;
	return {
		message,
		output: message,
		command: null,
		exitCode: null,
		failureClass: { kind: "Other" },
	};
}
