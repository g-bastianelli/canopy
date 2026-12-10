import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import type {
	CommandError,
	ExecutablesInfo,
	FailureClass,
	OperationStartedEvent,
	SelectionSessionId,
	TabEntry,
	TabsSnapshot,
} from "../ipc/bindings";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isStringOrNull(value: unknown): value is string | null {
	return typeof value === "string" || value === null;
}

function isFailureClass(value: unknown): value is FailureClass {
	return (
		isRecord(value) &&
		(value["kind"] === "Other" ||
			(value["kind"] === "IndexLocked" &&
				typeof value["lockPath"] === "string"))
	);
}

function isCommandError(value: unknown): value is CommandError {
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

function isExecutablesInfo(value: unknown): value is ExecutablesInfo {
	return (
		isRecord(value) &&
		isStringOrNull(value["git"]) &&
		isStringOrNull(value["gh"]) &&
		isStringOrNull(value["paradev"]) &&
		(value["pathSource"] === "loginShell" ||
			value["pathSource"] === "inheritedFallback")
	);
}

export const ExecutablesInfoSchema =
	Schema.declare<ExecutablesInfo>(isExecutablesInfo);

function isTabEntry(value: unknown): value is TabEntry {
	if (!isRecord(value) || typeof value["id"] !== "string") {
		return false;
	}
	if (value["status"] === "open") {
		const repo = value["repository"];
		return (
			isRecord(repo) &&
			typeof repo["id"] === "string" &&
			typeof repo["name"] === "string"
		);
	}
	return (
		value["status"] === "notFound" &&
		typeof value["name"] === "string" &&
		typeof value["path"] === "string" &&
		typeof value["reason"] === "string"
	);
}

export const TabEntrySchema = Schema.declare<TabEntry>(isTabEntry);

export function hasOperationFields(
	value: Record<string, unknown>,
): value is { repositoryId: string; operation: string; revision: number } {
	return (
		typeof value["repositoryId"] === "string" &&
		typeof value["operation"] === "string" &&
		typeof value["revision"] === "number" &&
		Number.isFinite(value["revision"])
	);
}

function isTabsSnapshot(value: unknown): value is TabsSnapshot {
	return (
		isRecord(value) &&
		Array.isArray(value["tabs"]) &&
		value["tabs"].every(isTabEntry) &&
		(value["activeTabId"] === null ||
			typeof value["activeTabId"] === "string") &&
		typeof value["revision"] === "number" &&
		Number.isFinite(value["revision"])
	);
}

export const TabsSnapshotSchema = Schema.declare<TabsSnapshot>(isTabsSnapshot);

export function isOperationStartedEvent(
	value: unknown,
): value is OperationStartedEvent {
	return isRecord(value) && hasOperationFields(value);
}

export const SelectionSessionIdSchema = Schema.declare<SelectionSessionId>(
	(value): value is SelectionSessionId =>
		typeof value === "number" && Number.isSafeInteger(value) && value > 0,
);

const MenuActionEvent = Schema.Literals(["openRepository", "closeTab"]);
export type MenuActionEvent = typeof MenuActionEvent.Type;

export const OperationLifecycleEvent = UiSchema.TaggedEnum({
	Started: {
		repositoryId: Schema.String,
		operation: Schema.String,
		revision: Schema.Finite,
	},
	Finished: {
		repositoryId: Schema.String,
		operation: Schema.String,
		succeeded: Schema.Boolean,
		revision: Schema.Finite,
	},
});
export type OperationLifecycleEvent = typeof OperationLifecycleEvent.Type;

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
