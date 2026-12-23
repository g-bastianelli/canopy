import { View } from "effect/ui";
import { Command } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { GraphView } from "../graph";
import type { TabEntry } from "../ipc/bindings";
import {
	type PullRequestStateValue,
	renderPullRequestUnavailableNotice,
	resolveActivePullRequestNotice,
} from "../pull-requests";
import { brandLockup, warningIcon } from "./missing-git-screen";
import {
	RepositoryShellMessage,
	type RepositoryShellModel,
} from "./repository-shell-model";

export const openRepositoryButtonRef = Html.ref("OpenRepository", "button");

export function tabButtonRef(tabId: string) {
	return Html.ref(`Tab:${tabId}`, "button");
}

export function makeFocusCommand(targetTabId: string | null) {
	return HtmlCommand.Focus.make({
		ref:
			targetTabId !== null
				? tabButtonRef(targetTabId)
				: openRepositoryButtonRef,
	}).pipe(Command.asNoop);
}

export function renderActivePullRequestNotice(
	h: Html.H<RepositoryShellMessage>,
	activeTab: TabEntry | null,
	pullRequests: PullRequestStateValue,
	model: RepositoryShellModel,
) {
	if (activeTab === null || activeTab.status !== "open") {
		return View.text("");
	}
	const activePrNotice = resolveActivePullRequestNotice(
		activeTab.repository.id,
		activeTab.repository.name,
		pullRequests,
		model.dismissedPrNoticeRevisionByRepository,
	);
	return activePrNotice !== null
		? renderPullRequestUnavailableNotice(
				h,
				activePrNotice.notice,
				RepositoryShellMessage.ClickedDismissPullRequestNotice({
					repositoryId: activePrNotice.repositoryId,
					revision: activePrNotice.revision,
				}),
			)
		: View.text("");
}

export function plusIcon<Msg>(h: Html.H<Msg>) {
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

export function tabPanelId(tabId: string): string {
	return `tab-panel-${tabId}`;
}

export function renderShellWorkspace(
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
						paradevAvailable: model.paradevAvailable,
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
