import { View } from "effect/ui";
import { type Html, HtmlKeyboard } from "effect/ui/html";
import { type OperationGate, renderCloseIcon } from "../components";
import type { PullTarget, PushTarget, TabEntry } from "../ipc/bindings";
import type { PullRequestStateValue } from "../pull-requests";
import {
	readRepositorySyncState,
	renderAutoFetchTabIndicator,
	renderSyncToolbar,
	type SyncStateValue,
} from "../sync";
import { renderMissingGitScreen, warningIcon } from "./missing-git-screen";
import { type OperationStateValue, readOperationGate } from "./operation-gate";
import {
	findActiveTab,
	RepositoryShellMessage,
	type RepositoryShellModel,
} from "./repository-shell-model";
import { renderShellPushDialogs } from "./repository-shell-push";
import {
	renderShellFeedbackBanners,
	renderShellPullDialog,
} from "./repository-shell-sync";
import {
	openRepositoryButtonRef,
	plusIcon,
	renderActivePullRequestNotice,
	renderShellWorkspace,
	tabButtonRef,
	tabPanelId,
} from "./repository-shell-workspace";
import type { PendingSyncAction } from "./sync-shell";

export { openRepositoryButtonRef };

function assertNever(value: never): never {
	throw new Error(`Unexpected tab entry: ${JSON.stringify(value)}`);
}

function tabDisplayName(tab: TabEntry): string {
	switch (tab.status) {
		case "open": {
			return tab.repository.name;
		}
		case "notFound": {
			return tab.name;
		}
		default: {
			return assertNever(tab);
		}
	}
}

function formatRunningOperation(operation: string | null): string {
	return operation === null || operation.trim().length === 0
		? "Running git operation\u2026"
		: `Running ${operation}\u2026`;
}

const tabNavShortcuts = HtmlKeyboard.shortcuts([
	{
		key: "ArrowLeft",
		message: RepositoryShellMessage.PressedTabNav({ direction: "prev" }),
	},
	{
		key: "ArrowRight",
		message: RepositoryShellMessage.PressedTabNav({ direction: "next" }),
	},
	{
		key: "Home",
		message: RepositoryShellMessage.PressedTabNav({ direction: "first" }),
	},
	{
		key: "End",
		message: RepositoryShellMessage.PressedTabNav({ direction: "last" }),
	},
]);

function renderTabItem(
	h: Html.H<RepositoryShellMessage>,
	tab: TabEntry,
	activeTabId: string | null,
	closingTabIds: ReadonlyArray<string>,
	operations: OperationStateValue,
	sync: SyncStateValue,
	expandedAutoFetchErrorRepositoryId: string | null,
) {
	const name = tabDisplayName(tab);
	const isActive = tab.id === activeTabId;
	const isNotFound = tab.status === "notFound";
	const isClosing = closingTabIds.includes(tab.id);
	const gate =
		tab.status === "open"
			? readOperationGate(operations, tab.repository.id)
			: { busy: false, operation: null };
	const syncInfo =
		tab.status === "open"
			? {
					repository: tab.repository,
					state: readRepositorySyncState(sync, tab.repository.id),
				}
			: null;
	const autoFetchFailed =
		syncInfo !== null && syncInfo.state.autoFetch.state === "failed";

	return h.div
		.key(tab.id)
		.class(
			"tab-item",
			...(isActive ? ["tab-item-active"] : []),
			...(isNotFound ? ["tab-item-not-found"] : []),
		)
		.children(
			h.button
				.ref(tabButtonRef(tab.id))
				.attr("type", "button")
				.class("tab-trigger")
				.attrs({
					role: "tab",
					"aria-selected": `${isActive}`,
					tabindex: isActive ? "0" : "-1",
					...(isActive ? { "aria-controls": tabPanelId(tab.id) } : {}),
					...(isNotFound ? { title: tab.path } : {}),
				})
				.on("click", RepositoryShellMessage.ClickedTab({ tabId: tab.id }))
				.on(
					"focus",
					RepositoryShellMessage.FocusedTabTrigger({ tabId: tab.id }),
				)
				.on("blur", RepositoryShellMessage.BlurredTabTrigger({ tabId: tab.id }))
				.on("keydown", tabNavShortcuts, { preventDefault: true })
				.children(
					isNotFound
						? warningIcon(h, "tab-warning-icon")
						: gate.busy
							? h.span
									.class("tab-operation-dot")
									.attrs({
										"aria-hidden": "true",
										title: formatRunningOperation(gate.operation),
									})
									.children("")
							: syncInfo !== null &&
								  syncInfo.state.autoFetch.state === "running"
								? renderAutoFetchTabIndicator(h, {
										repositoryName: syncInfo.repository.name,
										autoFetch: syncInfo.state.autoFetch,
										expanded: false,
										onToggleError: RepositoryShellMessage.ToggledAutoFetchError(
											{
												repositoryId: syncInfo.repository.id,
											},
										),
									})
								: View.text(""),
					h.span.class("tab-label").children(name),
				),
			syncInfo !== null && autoFetchFailed
				? renderAutoFetchTabIndicator(h, {
						repositoryName: syncInfo.repository.name,
						autoFetch: syncInfo.state.autoFetch,
						expanded:
							expandedAutoFetchErrorRepositoryId === syncInfo.repository.id,
						onToggleError: RepositoryShellMessage.ToggledAutoFetchError({
							repositoryId: syncInfo.repository.id,
						}),
					})
				: View.text(""),
			h.button
				.attr("type", "button")
				.class("tab-close")
				.attrs({
					"aria-label": `Close ${name}`,
					title: isActive ? `Close ${name} (\u2318W)` : `Close ${name}`,
				})
				.disabled(isClosing)
				.on("click", RepositoryShellMessage.ClickedCloseTab({ tabId: tab.id }))
				.on(
					"focus",
					RepositoryShellMessage.FocusedTabTrigger({ tabId: tab.id }),
				)
				.on("blur", RepositoryShellMessage.BlurredTabTrigger({ tabId: tab.id }))
				.children(renderCloseIcon(h, 12)),
		);
}

function renderTabBar(
	h: Html.H<RepositoryShellMessage>,
	model: RepositoryShellModel,
	operations: OperationStateValue,
	sync: SyncStateValue,
	activeTab: TabEntry | null,
	activeGate: OperationGate,
	activePullTarget: PullTarget | null,
	activePushTarget: PushTarget | null,
	activePendingSync: PendingSyncAction | null,
) {
	return h.header.class("tab-bar").children(
		h.div
			.class("tab-list")
			.attrs({ role: "tablist", "aria-label": "Open repositories" })
			.children(
				model.tabs.map((tab) =>
					renderTabItem(
						h,
						tab,
						model.activeTabId,
						model.closingTabIds,
						operations,
						sync,
						model.expandedAutoFetchErrorRepositoryId,
					),
				),
			),
		h.button
			.ref(openRepositoryButtonRef)
			.attr("type", "button")
			.class("tab-add")
			.attrs({
				"aria-label": "Open Repository",
				title: "Open Repository (\u2318O)",
			})
			.disabled(model.openingFolder)
			.on("click", RepositoryShellMessage.RequestedOpenRepository())
			.on("focus", RepositoryShellMessage.FocusedOpenRepository())
			.children(plusIcon(h)),
		activeTab !== null && activeTab.status === "open"
			? renderSyncToolbar(h, {
					gate: activeGate,
					pullTarget: activePullTarget,
					pushTarget: activePushTarget,
					pendingAction: activePendingSync,
					onFetch: RepositoryShellMessage.ClickedFetch({
						repositoryId: activeTab.repository.id,
					}),
					onPull: RepositoryShellMessage.ClickedPull({
						repositoryId: activeTab.repository.id,
						strategy: "default",
					}),
					onPush: RepositoryShellMessage.ClickedPush({
						repositoryId: activeTab.repository.id,
					}),
				})
			: View.text(""),
	);
}

export function renderRepositoryShell(
	h: Html.H<RepositoryShellMessage>,
	model: RepositoryShellModel,
	reads: {
		readonly operations: OperationStateValue;
		readonly sync: SyncStateValue;
		readonly pullRequests: PullRequestStateValue;
	},
) {
	const { operations, sync, pullRequests } = reads;
	if (model.phase === "missingGit") {
		return renderMissingGitScreen(h);
	}

	const activeTab = findActiveTab(model.tabs, model.activeTabId);
	const activeRepoId =
		activeTab !== null && activeTab.status === "open"
			? activeTab.repository.id
			: null;
	const activeGate =
		activeRepoId !== null
			? readOperationGate(operations, activeRepoId)
			: { busy: false, operation: null };
	const activePendingSync =
		activeRepoId !== null
			? (model.pendingSyncByRepository[activeRepoId] ?? null)
			: null;
	const activeSyncState =
		activeRepoId !== null ? readRepositorySyncState(sync, activeRepoId) : null;
	const activePullTarget = activeSyncState?.pullTarget ?? null;
	const activePushTarget = activeSyncState?.pushTarget ?? null;

	return h.div.class("app-shell").children(
		model.phase === "ready" && model.tabs.length > 0
			? renderTabBar(
					h,
					model,
					operations,
					sync,
					activeTab,
					activeGate,
					activePullTarget,
					activePushTarget,
					activePendingSync,
				)
			: View.text(""),
		...renderShellFeedbackBanners(
			h,
			model,
			sync,
			activeRepoId,
			activeGate,
			activePullTarget,
			activePushTarget,
		),
		renderActivePullRequestNotice(h, activeTab, pullRequests, model),
		activeGate.busy
			? h.div
					.class("operation-status-strip")
					.attrs({ role: "status", "aria-live": "polite" })
					.children(
						h.span
							.class("tab-operation-dot")
							.attr("aria-hidden", "true")
							.children(""),
						h.span.children(formatRunningOperation(activeGate.operation)),
					)
			: View.text(""),
		renderShellWorkspace(h, model, activeTab),
		renderShellPullDialog(h, model, activeRepoId),
		...renderShellPushDialogs(h, model, activeRepoId),
	);
}
