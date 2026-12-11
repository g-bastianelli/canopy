import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { OperationGate } from "../components";
import type { AutoFetchState, PullTarget } from "../ipc/bindings";
import { syncWarningIcon } from "./sync-error-report";

function fetchIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("sync-action-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "13",
			height: "13",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M13.2 7.5A5.2 5.2 0 0 0 4.3 4.3M2.8 8.5a5.2 5.2 0 0 0 8.9 3.2",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
			}),
			h.path.attrs({
				d: "M4.1 2.3v2.4h2.4M11.9 13.7v-2.4H9.5",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}

function pullIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("sync-action-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "13",
			height: "13",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M8 2.5v8.8M4.6 8.2 8 11.6l3.4-3.4M3.2 13.5h9.6",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}

function assertNeverPullTarget(value: never): never {
	throw new Error(`Unexpected pull target: ${JSON.stringify(value)}`);
}

function describePullButtonTitle(
	gate: OperationGate,
	pendingAction: "fetch" | "pull" | null,
	pullTarget: PullTarget | null,
): string {
	if (gate.busy) {
		return `Unavailable while ${gate.operation ?? "a git operation"} is running`;
	}
	if (pendingAction === "pull") {
		return "Pulling upstream changes\u2026";
	}
	if (pendingAction === "fetch") {
		return "Unavailable while fetch is starting";
	}
	if (pullTarget === null) {
		return "Checking branch upstream\u2026";
	}
	switch (pullTarget.kind) {
		case "available": {
			return `Pull ${pullTarget.upstream} into ${pullTarget.branch} using repository pull configuration`;
		}
		case "noUpstream": {
			return `Branch ${pullTarget.branch} has no upstream configured`;
		}
		case "detached": {
			return "Cannot pull while HEAD is detached";
		}
		case "unborn": {
			return `Branch ${pullTarget.branch} has no commits yet`;
		}
		case "unavailable": {
			return `Pull unavailable: ${pullTarget.error.message}`;
		}
		default: {
			return assertNeverPullTarget(pullTarget);
		}
	}
}

/**
 * Right-aligned sync toolbar rendered in the top chrome bar (AC-038, AC-041,
 * AC-071, AC-080). Manual Fetch and Pull are disabled while any user mutating
 * operation runs, and stay enabled while only background automatic fetch is active.
 */
export function renderSyncToolbar<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly gate: OperationGate;
		readonly pullTarget: PullTarget | null;
		readonly pendingAction?: "fetch" | "pull" | null;
		readonly onFetch: Msg;
		readonly onPull: Msg;
	},
): View.Content<Msg> {
	const pendingAction = options.pendingAction ?? null;
	const hasPending = pendingAction !== null;
	const fetchDisabled = options.gate.busy || hasPending;
	const isManualFetch =
		pendingAction === "fetch" ||
		(options.gate.busy && options.gate.operation === "fetch");
	const fetchTitle = options.gate.busy
		? `Unavailable while ${options.gate.operation ?? "a git operation"} is running`
		: pendingAction !== null
			? `Unavailable while ${pendingAction} is starting`
			: "Fetch all remotes and prune deleted remote-tracking branches";

	const hasUpstream = options.pullTarget?.kind === "available";
	const pullDisabled = options.gate.busy || hasPending || !hasUpstream;
	const isPulling =
		pendingAction === "pull" ||
		(options.gate.busy &&
			options.gate.operation !== null &&
			options.gate.operation.startsWith("pull"));
	const pullTitle = describePullButtonTitle(
		options.gate,
		pendingAction,
		options.pullTarget,
	);

	return h.div
		.class("sync-toolbar")
		.attrs({ role: "toolbar", "aria-label": "Repository sync" })
		.children(
			h.button
				.attr("type", "button")
				.class("shell-button", "shell-button-secondary", "sync-fetch-button")
				.disabled(fetchDisabled)
				.attrs({
					"data-sync-action": "fetch",
					title: fetchTitle,
					...(isManualFetch ? { "aria-busy": "true" } : {}),
				})
				.on("click", options.onFetch)
				.children(fetchIcon(h), isManualFetch ? "Fetching\u2026" : "Fetch"),
			h.button
				.attr("type", "button")
				.class("shell-button", "shell-button-secondary", "sync-pull-button")
				.disabled(pullDisabled)
				.attrs({
					"data-sync-action": "pull",
					title: pullTitle,
					...(isPulling ? { "aria-busy": "true" } : {}),
				})
				.on("click", options.onPull)
				.children(pullIcon(h), isPulling ? "Pulling\u2026" : "Pull"),
		);
}

function assertNeverAutoFetch(value: never): never {
	throw new Error(`Unexpected auto-fetch state: ${JSON.stringify(value)}`);
}

/**
 * Non-blocking per-tab indicator for automatic fetch state (AC-040).
 */
export function renderAutoFetchTabIndicator<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly repositoryName: string;
		readonly autoFetch: AutoFetchState;
		readonly expanded: boolean;
		readonly onToggleError: Msg;
	},
): View.Content<Msg> {
	switch (options.autoFetch.state) {
		case "idle": {
			return View.text("");
		}
		case "running": {
			return h.span
				.class("tab-operation-dot")
				.attrs({
					"aria-hidden": "true",
					title: "Fetching remotes in background\u2026",
				})
				.children("");
		}
		case "failed": {
			const message = options.autoFetch.error.message;
			return h.button
				.attr("type", "button")
				.class("tab-auto-fetch-warning")
				.attrs({
					"data-auto-fetch-error": "true",
					"aria-label": `Automatic fetch failed for ${options.repositoryName}: ${message}`,
					"aria-expanded": `${options.expanded}`,
					title: `Automatic fetch failed: ${message}. Will retry at the next interval.`,
				})
				.on("click", options.onToggleError)
				.children(syncWarningIcon(h, "tab-warning-icon", 13));
		}
		default: {
			return assertNeverAutoFetch(options.autoFetch);
		}
	}
}
