import { Schema } from "effect";
import type {
	OperationActionOutcome,
	OperationActionResult,
	RepositoryOperation,
} from "../ipc/bindings";
import { isRecord } from "../ipc/command-error";

export type ActiveRepositoryOperation = Exclude<RepositoryOperation, "none">;

export function isActiveRepositoryOperation(
	value: unknown,
): value is ActiveRepositoryOperation {
	return value === "merge" || value === "rebase" || value === "cherryPick";
}

export const ActiveRepositoryOperationSchema =
	Schema.declare<ActiveRepositoryOperation>(isActiveRepositoryOperation);

function isRepositoryOperation(value: unknown): value is RepositoryOperation {
	return value === "none" || isActiveRepositoryOperation(value);
}

function isNonNegativeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isOperationActionOutcome(
	value: unknown,
): value is OperationActionOutcome {
	if (!isRecord(value) || typeof value["kind"] !== "string") {
		return false;
	}
	switch (value["kind"]) {
		case "completed": {
			return true;
		}
		case "stoppedWithConflicts": {
			return (
				isRepositoryOperation(value["operation"]) &&
				isNonNegativeInt(value["conflictCount"])
			);
		}
		case "stoppedWithoutConflicts": {
			return (
				isRepositoryOperation(value["operation"]) &&
				typeof value["canSkipOperation"] === "boolean"
			);
		}
		default: {
			return false;
		}
	}
}

function isOperationActionResult(
	value: unknown,
): value is OperationActionResult {
	return (
		isRecord(value) &&
		isRepositoryOperation(value["operation"]) &&
		typeof value["command"] === "string" &&
		isOperationActionOutcome(value["outcome"]) &&
		(value["notice"] === null || typeof value["notice"] === "string")
	);
}

export const OperationActionResultSchema =
	Schema.declare<OperationActionResult>(isOperationActionResult);
