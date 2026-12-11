import { View } from "effect/ui";
import { Html, HtmlKeyboard } from "effect/ui/html";
import {
	type OperationGate,
	renderCloseIcon,
	renderCommandErrorNotice,
} from "../components";
import type { TabEntry } from "../ipc/bindings";
import {
	readRepositorySyncState,
	renderAutoFetchFailureNotice,
	renderAutoFetchTabIndicator,
	renderSyncFailureReport,
	renderSyncToolbar,
	type SyncStateValue,
} from "../sync";
import { renderWorktreeNotice } from "../worktrees";
import { renderMissingGitScreen, warningIcon } from "./missing-git-screen";
import { type OperationStateValue, readOperationGate } from "./operation-gate";
import {
	findActiveTab,
	RepositoryShellMessage,
	type RepositoryShellModel,
} from "./repository-shell-model";
import {
	openRepositoryButtonRef,
	renderShellWorkspace,
	tabPanelId,
} from "./repository-shell-workspace";

export { openRepositoryButtonRef };

export function tabButtonRef(tabId: string) {
	return Html.ref(`Tab:${tabId}`, "button");
}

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

function plusIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.attrs({
			viewBox: "0 0 16 16",
			width: "14",
			height: "14",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M8 3v10M3 8h10",
				stroke: "currentColor",
				"stroke-width": "1.6",
				"stroke-linecap": "round",
			}),
		);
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
					onFetch: RepositoryShellMessage.ClickedFetch({
						repositoryId: activeTab.repository.id,
					}),
				})
			: View.text(""),
	);
}

function findExpandedAutoFetchError(
	tabs: ReadonlyArray<TabEntry>,
	sync: SyncStateValue,
	expandedRepositoryId: string | null,
) {
	if (expandedRepositoryId === null) {
		return null;
	}
	const tab = tabs.find(
		(entry) =>
			entry.status === "open" && entry.repository.id === expandedRepositoryId,
	);
	if (tab === undefined || tab.status !== "open") {
		return null;
	}
	const state = readRepositorySyncState(sync, tab.repository.id);
	return state.autoFetch.state === "failed"
		? { repositoryName: tab.repository.name, error: state.autoFetch.error }
		: null;
}

export function renderRepositoryShell(
	h: Html.H<RepositoryShellMessage>,
	model: RepositoryShellModel,
	operations: OperationStateValue,
	sync: SyncStateValue,
) {
	if (model.phase === "missingGit") {
		return renderMissingGitScreen(h);
	}

	const activeTab = findActiveTab(model.tabs, model.activeTabId);
	const activeGate =
		activeTab !== null && activeTab.status === "open"
			? readOperationGate(operations, activeTab.repository.id)
			: { busy: false, operation: null };
	const activeFetchError =
		activeTab !== null && activeTab.status === "open"
			? (model.fetchErrorsByRepository[activeTab.repository.id] ?? null)
			: null;
	const expandedAutoFetchError = findExpandedAutoFetchError(
		model.tabs,
		sync,
		model.expandedAutoFetchErrorRepositoryId,
	);

	return h.div.class("app-shell").children(
		model.phase === "ready" && model.tabs.length > 0
			? renderTabBar(h, model, operations, sync, activeTab, activeGate)
			: View.text(""),
		model.shellError !== null
			? renderCommandErrorNotice(h, {
					action: model.shellError.action,
					error: model.shellError.error,
					onDismiss: RepositoryShellMessage.ClickedDismissError(),
				})
			: View.text(""),
		activeTab !== null &&
			activeTab.status === "open" &&
			activeFetchError !== null
			? renderSyncFailureReport(h, {
					action: "Fetch",
					error: activeFetchError,
					onDismiss: RepositoryShellMessage.ClickedDismissFetchError({
						repositoryId: activeTab.repository.id,
					}),
					retry: {
						label: "Retry",
						onRetry: RepositoryShellMessage.ClickedFetch({
							repositoryId: activeTab.repository.id,
						}),
						disabled: activeGate.busy,
					},
				})
			: View.text(""),
		expandedAutoFetchError !== null
			? renderAutoFetchFailureNotice(h, {
					repositoryName: expandedAutoFetchError.repositoryName,
					error: expandedAutoFetchError.error,
					onDismiss: RepositoryShellMessage.ClickedDismissAutoFetchError(),
				})
			: View.text(""),
		model.worktreeNotice !== null
			? renderWorktreeNotice(
					h,
					model.worktreeNotice,
					RepositoryShellMessage.ClickedDismissWorktreeNotice(),
				)
			: View.text(""),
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
	);
}
