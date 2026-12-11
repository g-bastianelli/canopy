import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import type {
	AutoFetchState,
	AutoFetchStatusEvent,
	FetchResult,
	PullResult,
	PullStrategy,
	PullTarget,
	RepositoryClosedEvent,
	RepositoryOperation,
	RepositoryPullTarget,
	SyncTrigger,
	SyncTriggeredEvent,
} from "../ipc/bindings";
import {
	CommandErrorSchema,
	isCommandError,
	isRecord,
	toCommandError,
} from "../ipc/command-error";

export { CommandErrorSchema, toCommandError };

function isFetchResult(value: unknown): value is FetchResult {
	return isRecord(value) && typeof value["command"] === "string";
}

export const FetchResultSchema = Schema.declare<FetchResult>(isFetchResult);

function isPullStrategy(value: unknown): value is PullStrategy {
	return value === "default" || value === "rebase" || value === "merge";
}

export const PullStrategySchema = Schema.declare<PullStrategy>(isPullStrategy);

export const PullStrategyChoiceSchema = Schema.Literals(["rebase", "merge"]);
export type PullStrategyChoice = typeof PullStrategyChoiceSchema.Type;

export function isPullTarget(value: unknown): value is PullTarget {
	if (!isRecord(value) || typeof value["kind"] !== "string") {
		return false;
	}
	switch (value["kind"]) {
		case "available": {
			return (
				typeof value["branch"] === "string" &&
				typeof value["upstream"] === "string"
			);
		}
		case "noUpstream":
		case "unborn": {
			return typeof value["branch"] === "string";
		}
		case "detached": {
			return true;
		}
		case "unavailable": {
			return isCommandError(value["error"]);
		}
		default: {
			return false;
		}
	}
}

export const PullTargetSchema = Schema.declare<PullTarget>(isPullTarget);

export function isRepositoryPullTarget(
	value: unknown,
): value is RepositoryPullTarget {
	return (
		isRecord(value) &&
		typeof value["repositoryId"] === "string" &&
		isPullTarget(value["target"])
	);
}

function isRepositoryOperation(value: unknown): value is RepositoryOperation {
	return (
		value === "none" ||
		value === "merge" ||
		value === "rebase" ||
		value === "cherryPick"
	);
}

function isPullResult(value: unknown): value is PullResult {
	return (
		isRecord(value) &&
		typeof value["branch"] === "string" &&
		typeof value["upstream"] === "string" &&
		typeof value["command"] === "string" &&
		isPullStrategy(value["strategy"]) &&
		typeof value["stoppedWithConflicts"] === "boolean" &&
		isRepositoryOperation(value["operation"])
	);
}

export const PullResultSchema = Schema.declare<PullResult>(isPullResult);

export function extractRepositoryIdEvent(value: unknown): string | null {
	return isRecord(value) && typeof value["repositoryId"] === "string"
		? value["repositoryId"]
		: null;
}

function isAutoFetchState(value: unknown): value is AutoFetchState {
	if (!isRecord(value) || typeof value["state"] !== "string") {
		return false;
	}
	switch (value["state"]) {
		case "idle":
		case "running": {
			return true;
		}
		case "failed": {
			return isCommandError(value["error"]);
		}
		default: {
			return false;
		}
	}
}

export const AutoFetchStateSchema =
	Schema.declare<AutoFetchState>(isAutoFetchState);

export function isAutoFetchStatusEvent(
	value: unknown,
): value is AutoFetchStatusEvent {
	return (
		isRecord(value) &&
		typeof value["repositoryId"] === "string" &&
		isAutoFetchState(value["status"]) &&
		typeof value["revision"] === "number" &&
		Number.isFinite(value["revision"])
	);
}

function isSyncTrigger(value: unknown): value is SyncTrigger {
	return (
		value === "tabOpen" || value === "manualFetch" || value === "autoFetch"
	);
}

export const SyncTriggerSchema = Schema.declare<SyncTrigger>(isSyncTrigger);

export function isSyncTriggeredEvent(
	value: unknown,
): value is SyncTriggeredEvent {
	return (
		isRecord(value) &&
		typeof value["repositoryId"] === "string" &&
		isSyncTrigger(value["trigger"]) &&
		typeof value["revision"] === "number" &&
		Number.isFinite(value["revision"])
	);
}

export function isRepositoryClosedEvent(
	value: unknown,
): value is RepositoryClosedEvent {
	return isRecord(value) && typeof value["repositoryId"] === "string";
}

export const SyncEvent = UiSchema.TaggedEnum({
	AutoFetchStatus: {
		repositoryId: Schema.String,
		status: AutoFetchStateSchema,
		revision: Schema.Finite,
	},
	SyncTriggered: {
		repositoryId: Schema.String,
		trigger: SyncTriggerSchema,
		revision: Schema.Finite,
	},
	PullTargetUpdated: {
		repositoryId: Schema.String,
		target: PullTargetSchema,
		revision: Schema.Finite,
	},
	RepositoryClosed: {
		repositoryId: Schema.String,
	},
});
export type SyncEvent = typeof SyncEvent.Type;
