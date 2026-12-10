import { View } from "effect/ui";
import { Html, HtmlKeyboard } from "effect/ui/html";
import { renderCloseIcon, renderCommandErrorNotice } from "../components";
import { GraphView } from "../graph";
import type { TabEntry } from "../ipc/bindings";
import { renderWorktreeNotice } from "../worktrees";
import {
	brandLockup,
	renderMissingGitScreen,
	warningIcon,
} from "./missing-git-screen";
import { type OperationStateValue, readOperationGate } from "./operation-gate";
import {
	findActiveTab,
	RepositoryShellMessage,
	type RepositoryShellModel,
} from "./repository-shell-model";

export function tabButtonRef(tabId: string) {
	return Html.ref(`Tab:${tabId}`, "button");
}

export const openRepositoryButtonRef = Html.ref("OpenRepository", "button");

function tabPanelId(tabId: string): string {
	return `tab-panel-${tabId}`;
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
) {
	const name = tabDisplayName(tab);
	const isActive = tab.id === activeTabId;
	const isNotFound = tab.status === "notFound";
	const isClosing = closingTabIds.includes(tab.id);
	const gate =
		tab.status === "open"
			? readOperationGate(operations, tab.repository.id)
			: { busy: false, operation: null };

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
							: View.text(""),
					h.span.class("tab-label").children(name),
				),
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
	);
}

function renderWorkspace(
	h: Html.H<RepositoryShellMessage>,
	model: RepositoryShellModel,
	activeTab: TabEntry | null,
) {
	if (model.phase === "loading" || activeTab === null) {
		return h.main
			.class("tab-workspace", "tab-workspace-empty")
			.children(
				h.div
					.class("empty-shell")
					.children(
						brandLockup(h),
						model.phase === "ready"
							? h.div
									.class("empty-shell-actions")
									.children(
										h.p
											.class("empty-shell-copy")
											.children(
												"Open a git working copy to inspect branches, commits, and worktrees.",
											),
										h.button
											.ref(openRepositoryButtonRef)
											.attr("type", "button")
											.class(
												"shell-button",
												"shell-button-primary",
												"empty-shell-cta",
											)
											.disabled(model.openingFolder)
											.on(
												"click",
												RepositoryShellMessage.RequestedOpenRepository(),
											)
											.on(
												"focus",
												RepositoryShellMessage.FocusedOpenRepository(),
											)
											.children("Open Repository\u2026"),
										h.p
											.class("empty-shell-shortcut")
											.children(
												"Press ",
												h.kbd.children("\u2318O"),
												" to open a repository",
											),
									)
							: View.text(""),
					),
			);
	}

	if (activeTab.status === "notFound") {
		return h.main.class("tab-workspace", "tab-workspace-centered").children(
			h.section
				.class("not-found-panel")
				.attrs({
					id: tabPanelId(activeTab.id),
					role: "tabpanel",
					"aria-label": activeTab.name,
				})
				.children(
					h.div
						.class("not-found-header")
						.children(
							warningIcon(h, "not-found-icon"),
							h.h2("Repository not found"),
						),
					h.p.class("not-found-reason").children(activeTab.reason),
					h.p.class("not-found-path").children(activeTab.path),
					h.div.class("not-found-actions").children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-secondary")
							.on(
								"click",
								RepositoryShellMessage.ClickedCloseTab({
									tabId: activeTab.id,
								}),
							)
							.children("Close tab"),
					),
				),
		);
	}

	return h.main.class("tab-workspace").children(
		h.section
			.class("repository-body")
			.attrs({
				id: tabPanelId(activeTab.id),
				role: "tabpanel",
				"aria-label": activeTab.repository.name,
				"data-repository-id": activeTab.repository.id,
			})
			.children(
				GraphView(h, {
					key: activeTab.repository.id,
					props: {
						repositoryId: activeTab.repository.id,
						repositoryName: activeTab.repository.name,
					},
					onEmit: {
						WorktreeActivated: ({ repositoryId, worktree }) =>
							RepositoryShellMessage.ActivatedWorktree({
								repositoryId,
								worktree,
							}),
					},
				}),
			),
	);
}

export function renderRepositoryShell(
	h: Html.H<RepositoryShellMessage>,
	model: RepositoryShellModel,
	operations: OperationStateValue,
): View.Content<RepositoryShellMessage> {
	if (model.phase === "missingGit") {
		return renderMissingGitScreen(h);
	}

	const activeTab = findActiveTab(model.tabs, model.activeTabId);
	const activeGate =
		activeTab !== null && activeTab.status === "open"
			? readOperationGate(operations, activeTab.repository.id)
			: { busy: false, operation: null };

	return h.div.class("app-shell").children(
		model.phase === "ready" && model.tabs.length > 0
			? renderTabBar(h, model, operations)
			: View.text(""),
		model.shellError !== null
			? renderCommandErrorNotice(h, {
					action: model.shellError.action,
					error: model.shellError.error,
					onDismiss: RepositoryShellMessage.ClickedDismissError(),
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
		renderWorkspace(h, model, activeTab),
	);
}
