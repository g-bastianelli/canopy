import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { OperationGate } from "../components";
import type { AutoFetchState, PullTarget, PushTarget } from "../ipc/bindings";
import { syncWarningIcon } from "./sync-error-report";
import { fetchIcon, pullIcon, pushIcon } from "./sync-toolbar-icons";

function assertNeverPullTarget(value: never): never {
	throw new Error(`Unexpected pull target: ${JSON.stringify(value)}`);
}

function assertNeverPushTarget(value: never): never {
	throw new Error(`Unexpected push target: ${JSON.stringify(value)}`);
}

function describePullButtonTitle(
	gate: OperationGate,
	pendingAction: "fetch" | "pull" | "push" | null,
	pullTarget: PullTarget | null,
): string {
	if (gate.busy) {
		return `Unavailable while ${gate.operation ?? "a git operation"} is running`;
	}
	if (pendingAction === "pull") {
		return "Pulling upstream changes\u2026";
	}
	if (pendingAction !== null) {
		return `Unavailable while ${pendingAction} is starting`;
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

function isPushTargetEnabled(pushTarget: PushTarget | null): boolean {
	if (pushTarget === null) {
		return false;
	}
	switch (pushTarget.kind) {
		case "upstream":
		case "singleRemote":
		case "multipleRemotes": {
			return true;
		}
		case "noRemote":
		case "detached":
		case "unborn":
		case "unavailable": {
			return false;
		}
		default: {
			return assertNeverPushTarget(pushTarget);
		}
	}
}

function describePushButtonTitle(
	gate: OperationGate,
	pendingAction: "fetch" | "pull" | "push" | null,
	pushTarget: PushTarget | null,
): string {
	if (gate.busy) {
		return `Unavailable while ${gate.operation ?? "a git operation"} is running`;
	}
	if (pendingAction === "push") {
		return "Pushing current branch\u2026";
	}
	if (pendingAction !== null) {
		return `Unavailable while ${pendingAction} is starting`;
	}
	if (pushTarget === null) {
		return "Checking remote target\u2026";
	}
	switch (pushTarget.kind) {
		case "upstream": {
			return `Push ${pushTarget.branch} to ${pushTarget.upstream}`;
		}
		case "singleRemote": {
			return `Push ${pushTarget.branch} to ${pushTarget.remote} and set upstream`;
		}
		case "multipleRemotes": {
			return `Choose a remote to push ${pushTarget.branch} to`;
		}
		case "noRemote": {
			return "No remote is configured";
		}
		case "detached": {
			return "Cannot push while HEAD is detached";
		}
		case "unborn": {
			return `Branch ${pushTarget.branch} has no commits yet`;
		}
		case "unavailable": {
			return `Push unavailable: ${pushTarget.error.message}`;
		}
		default: {
			return assertNeverPushTarget(pushTarget);
		}
	}
}

type PendingToolbarAction = "fetch" | "pull" | "push" | null;

function describeFetchButtonTitle(
	gate: OperationGate,
	pendingAction: PendingToolbarAction,
): string {
	if (gate.busy) {
		return `Unavailable while ${gate.operation ?? "a git operation"} is running`;
	}
	if (pendingAction !== null) {
		return `Unavailable while ${pendingAction} is starting`;
	}
	return "Fetch all remotes and prune deleted remote-tracking branches";
}

function renderFetchButton<Msg>(
	h: Html.H<Msg>,
	gate: OperationGate,
	pendingAction: PendingToolbarAction,
	onFetch: Msg,
) {
	const disabled = gate.busy || pendingAction !== null;
	const isManualFetch =
		pendingAction === "fetch" || (gate.busy && gate.operation === "fetch");
	return h.button
		.attr("type", "button")
		.class("shell-button", "shell-button-secondary", "sync-fetch-button")
		.disabled(disabled)
		.attrs({
			"data-sync-action": "fetch",
			title: describeFetchButtonTitle(gate, pendingAction),
			...(isManualFetch ? { "aria-busy": "true" } : {}),
		})
		.on("click", onFetch)
		.children(fetchIcon(h), isManualFetch ? "Fetching\u2026" : "Fetch");
}

function renderPullButton<Msg>(
	h: Html.H<Msg>,
	gate: OperationGate,
	pendingAction: PendingToolbarAction,
	pullTarget: PullTarget | null,
	onPull: Msg,
) {
	const disabled =
		gate.busy || pendingAction !== null || pullTarget?.kind !== "available";
	const isPulling =
		pendingAction === "pull" ||
		(gate.busy && gate.operation !== null && gate.operation.startsWith("pull"));
	return h.button
		.attr("type", "button")
		.class("shell-button", "shell-button-secondary", "sync-pull-button")
		.disabled(disabled)
		.attrs({
			"data-sync-action": "pull",
			title: describePullButtonTitle(gate, pendingAction, pullTarget),
			...(isPulling ? { "aria-busy": "true" } : {}),
		})
		.on("click", onPull)
		.children(pullIcon(h), isPulling ? "Pulling\u2026" : "Pull");
}

function renderPushButton<Msg>(
	h: Html.H<Msg>,
	gate: OperationGate,
	pendingAction: PendingToolbarAction,
	pushTarget: PushTarget | null,
	onPush: Msg,
) {
	const disabled =
		gate.busy || pendingAction !== null || !isPushTargetEnabled(pushTarget);
	const isPushing =
		pendingAction === "push" ||
		(gate.busy &&
			(gate.operation === "push" ||
				gate.operation === "force push with lease"));
	const noRemoteConfigured = pushTarget?.kind === "noRemote";
	const noRemoteHintId = "sync-push-no-remote-hint";

	return [
		h.button
			.attr("type", "button")
			.class("shell-button", "shell-button-primary", "sync-push-button")
			.disabled(disabled)
			.attrs({
				"data-sync-action": "push",
				title: describePushButtonTitle(gate, pendingAction, pushTarget),
				...(noRemoteConfigured ? { "aria-describedby": noRemoteHintId } : {}),
				...(isPushing ? { "aria-busy": "true" } : {}),
			})
			.on("click", onPush)
			.children(pushIcon(h), isPushing ? "Pushing\u2026" : "Push"),
		noRemoteConfigured
			? h.span
					.class("sync-toolbar-hint")
					.attrs({
						id: noRemoteHintId,
						"data-reason": "push-no-remote",
					})
					.children("No remote configured")
			: View.text(""),
	];
}

/**
 * Right-aligned sync toolbar rendered in the top chrome bar (AC-038, AC-041,
 * AC-043, AC-044, AC-071, AC-074, AC-075, AC-080). Manual Fetch, Pull, and
 * Push are disabled while any user mutating operation runs, and stay enabled
 * while only background automatic fetch is active.
 */
export function renderSyncToolbar<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly gate: OperationGate;
		readonly pullTarget: PullTarget | null;
		readonly pushTarget: PushTarget | null;
		readonly pendingAction?: PendingToolbarAction;
		readonly onFetch: Msg;
		readonly onPull: Msg;
		readonly onPush: Msg;
	},
): View.Content<Msg> {
	const pendingAction = options.pendingAction ?? null;

	return h.div
		.class("sync-toolbar")
		.attrs({ role: "toolbar", "aria-label": "Repository sync" })
		.children(
			renderFetchButton(h, options.gate, pendingAction, options.onFetch),
			renderPullButton(
				h,
				options.gate,
				pendingAction,
				options.pullTarget,
				options.onPull,
			),
			...renderPushButton(
				h,
				options.gate,
				pendingAction,
				options.pushTarget,
				options.onPush,
			),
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
