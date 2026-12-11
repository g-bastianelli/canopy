import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import type {
	AutoFetchState,
	AutoFetchStatusEvent,
	FetchResult,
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
});
export type SyncEvent = typeof SyncEvent.Type;
