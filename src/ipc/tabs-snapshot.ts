import { Schema } from "effect";
import type { TabEntry, TabsSnapshot } from "./bindings";
import { isRecord } from "./command-error";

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

export function isTabsSnapshot(value: unknown): value is TabsSnapshot {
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
