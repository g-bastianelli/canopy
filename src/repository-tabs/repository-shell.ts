import { Component, Subscription } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";
import { PullRequestStateKey } from "../pull-requests";
import { SyncStateKey } from "../sync";
import { OperationStateKey } from "./operation-gate";
import { pushUpdateHandlers } from "./repository-shell-push";
import {
	applySetActiveFailure,
	closeTabRequestArgs,
	createInitialShellModel,
	findActiveTab,
	planTabNavUpdate,
	RepositoryShellMessage,
	RepositoryShellModel,
} from "./repository-shell-model";
import { syncUpdateHandlers } from "./repository-shell-sync";
import { renderRepositoryShell } from "./repository-shell-view";
import { makeFocusCommand } from "./repository-shell-workspace";
import {
	CloseRepositoryTab,
	LoadEnvironment,
	menuActionsStream,
	OpenRepositoryTab,
	PickRepositoryFolder,
	repositoryShellLayer,
	RestoreTabs,
	SetActiveTab,
} from "./tab-commands";
import {
	applyCloseTabUpdate,
	applyOpenTabUpdate,
	applyRestoreTabsUpdate,
	applySetActiveUpdate,
} from "./tab-snapshot-updates";
import {
	applyWorktreeOpenResult,
	OpenWorktree,
	planWorktreeActivation,
	settleOpeningWorktree,
} from "./worktree-shell";

export {
	CloseRepositoryTab,
	LoadEnvironment,
	OpenRepositoryTab,
	OpenWorktree,
	PickRepositoryFolder,
	RestoreTabs,
	SetActiveTab,
};

export const RepositoryShellNoDeps = Html.component({
	name: "RepositoryShell",
	model: RepositoryShellModel,
	message: RepositoryShellMessage,
	reads: {
		operations: OperationStateKey,
		sync: SyncStateKey,
		pullRequests: PullRequestStateKey,
	},
}).make({
	init: ($) => $.set(createInitialShellModel()).run(LoadEnvironment.make({})),
	update: {
		SucceededLoadEnvironment: ($, { executables }) =>
			executables.git === null
				? $.evolve({ phase: "missingGit", shellError: null })
				: $.evolve({ paradevAvailable: executables.paradev !== null }).run(
						RestoreTabs.make({}),
					),
		FailedLoadEnvironment: ($, { error }) =>
			$.evolve({
				phase: "ready",
				shellError: { action: "Check git installation", error },
			}),
		SucceededRestoreTabs: ($, { snapshot }) => {
			const { patch, focusTargetTabId } = applyRestoreTabsUpdate(
				$.model,
				snapshot,
			);
			const next = $.evolve(patch);
			return focusTargetTabId === undefined
				? next
				: next.run(makeFocusCommand(focusTargetTabId));
		},
		FailedRestoreTabs: ($, { error }) =>
			$.evolve({
				phase: "ready",
				shellError: { action: "Restore open tabs", error },
			}),
		RequestedOpenRepository: ($) =>
			$.model.phase === "ready" && !$.model.openingFolder
				? $.evolve({ openingFolder: true, shellError: null }).run(
						PickRepositoryFolder.make({}),
					)
				: $.model,
		CompletedPickFolder: ($, { path }) => {
			const next = $.evolve({ openingFolder: false });
			return path === null ? next : next.run(OpenRepositoryTab.make({ path }));
		},
		FailedPickFolder: ($, { error }) =>
			$.evolve({
				openingFolder: false,
				shellError: { action: "Open repository", error },
			}),
		SucceededOpenTab: ($, { snapshot }) => {
			const { patch, focusTargetTabId } = applyOpenTabUpdate($.model, snapshot);
			const next = $.evolve(patch);
			return focusTargetTabId === undefined
				? next
				: next.run(makeFocusCommand(focusTargetTabId));
		},
		FailedOpenTab: ($, { error }) =>
			$.evolve({ shellError: { action: "Open repository", error } }),
		ClickedTab: ($, { tabId }) => {
			if (
				!$.model.tabs.some((tab) => tab.id === tabId) ||
				$.model.activeTabId === tabId
			) {
				return $.model;
			}
			const revision = $.model.selectionRevision + 1;
			// Switch optimistically so tab navigation never waits for git I/O (AC-016).
			return $.evolve({
				activeTabId: tabId,
				selectionRevision: revision,
				pendingSelection: true,
			}).run(SetActiveTab.make({ tabId, revision }));
		},
		PressedTabNav: ($, { direction }) => {
			const plan = planTabNavUpdate($.model, direction);
			if (plan === null) {
				return $.model;
			}
			const next = $.evolve(plan.patch);
			if (plan.setActive !== null && plan.focusTabId !== null) {
				return next.run(
					SetActiveTab.make(plan.setActive),
					makeFocusCommand(plan.focusTabId),
				);
			}
			if (plan.setActive !== null) {
				return next.run(SetActiveTab.make(plan.setActive));
			}
			return plan.focusTabId === null
				? next
				: next.run(makeFocusCommand(plan.focusTabId));
		},
		SucceededSetActiveTab: ($, { snapshot, revision }) => {
			const { patch, focusTargetTabId } = applySetActiveUpdate(
				$.model,
				snapshot,
				revision,
			);
			const next = $.evolve(patch);
			return focusTargetTabId === undefined
				? next
				: next.run(makeFocusCommand(focusTargetTabId));
		},
		FailedSetActiveTab: ($, { error, revision }) =>
			$.evolve(applySetActiveFailure($.model, error, revision)),
		ClickedCloseTab: ($, { tabId }) =>
			$.model.closingTabIds.includes(tabId)
				? $.model
				: $.evolve({
						closingTabIds: [...$.model.closingTabIds, tabId],
						shellError: null,
					}).run(CloseRepositoryTab.make(closeTabRequestArgs($.model, tabId))),
		RequestedCloseActiveTab: ($) => {
			if ($.model.phase !== "ready") {
				return $.model;
			}
			const activeTab = findActiveTab($.model.tabs, $.model.activeTabId);
			if (activeTab === null || $.model.closingTabIds.includes(activeTab.id)) {
				return $.model;
			}
			return $.evolve({
				closingTabIds: [...$.model.closingTabIds, activeTab.id],
				shellError: null,
			}).run(
				CloseRepositoryTab.make(closeTabRequestArgs($.model, activeTab.id)),
			);
		},
		SucceededCloseTab: ($, { snapshot, tabId }) => {
			const { patch, focusTargetTabId } = applyCloseTabUpdate(
				$.model,
				snapshot,
				tabId,
			);
			const next = $.evolve(patch);
			return focusTargetTabId === undefined
				? next
				: next.run(makeFocusCommand(focusTargetTabId));
		},
		FailedCloseTab: ($, { error, tabId }) =>
			$.evolve({
				closingTabIds: $.model.closingTabIds.filter((id) => id !== tabId),
				shellError: { action: "Close tab", error },
			}),
		ClickedDismissError: ($) => $.evolve({ shellError: null }),
		ActivatedWorktree: ($, { repositoryId, worktree }) => {
			const planned = planWorktreeActivation($.model, repositoryId, worktree);
			if (planned === null) {
				return $.model;
			}
			const next = $.evolve(planned.patch);
			return planned.command !== null ? next.run(planned.command) : next;
		},
		SucceededOpenWorktree: ($, { result, activationRevision }) => {
			const { patch, focusTargetTabId } = applyWorktreeOpenResult(
				$.model,
				result,
				activationRevision,
			);
			const next = $.evolve(patch);
			return focusTargetTabId === undefined
				? next
				: next.run(makeFocusCommand(focusTargetTabId));
		},
		FailedOpenWorktree: ($, { error, activationRevision }) => {
			const failedParadevOpen = Object.values(
				$.model.openingWorktreeByRepository,
			).some(
				(opening) =>
					opening.activationRevision === activationRevision &&
					opening.destination === "paradev",
			);
			// AC-052: a failed Paradev open is explained even after a newer activation.
			const explains =
				failedParadevOpen ||
				activationRevision === $.model.worktreeActivationRevision;
			return $.evolve({
				openingWorktreeByRepository: settleOpeningWorktree(
					$.model,
					activationRevision,
				),
				...(explains ? { shellError: { action: "Open worktree", error } } : {}),
			});
		},
		ClickedDismissWorktreeNotice: ($) => $.evolve({ worktreeNotice: null }),
		...syncUpdateHandlers,
		...pushUpdateHandlers,
		ClickedDismissPullRequestNotice: ($, { repositoryId, revision }) =>
			$.evolve({
				dismissedPrNoticeRevisionByRepository: {
					...$.model.dismissedPrNoticeRevisionByRepository,
					[repositoryId]: revision,
				},
			}),
		FocusedTabTrigger: ($, { tabId }) =>
			$.evolve({ focusedTabId: tabId, pendingFocusHandoff: false }),
		BlurredTabTrigger: ($, { tabId }) =>
			$.model.focusedTabId === tabId
				? $.evolve({ focusedTabId: null, pendingFocusHandoff: false })
				: $.model,
		FocusedOpenRepository: ($) =>
			$.model.pendingFocusHandoff && $.model.focusedTabId !== null
				? $.model
				: $.evolve({ focusedTabId: null, pendingFocusHandoff: false }),
	},
	subscriptions: ({ model }) => [
		Subscription.make("menu", menuActionsStream),
		model.phase === "ready" &&
			HtmlSubscription.shortcuts([
				{
					key: "o",
					meta: true,
					whileTyping: true,
					message: RepositoryShellMessage.RequestedOpenRepository(),
				},
				{
					key: "w",
					meta: true,
					whileTyping: true,
					message: RepositoryShellMessage.RequestedCloseActiveTab(),
				},
			]),
	],
	view: (h, model) => renderRepositoryShell(h, model, h.reads),
});

export const RepositoryShell = RepositoryShellNoDeps.pipe(
	Component.provide(repositoryShellLayer),
);
