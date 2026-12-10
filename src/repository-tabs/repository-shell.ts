import { Effect, Layer, Schema, Stream } from "effect";
import { Command, Component, Subscription } from "effect/ui";
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html";
import type { CommandError } from "../ipc/bindings";
import { OperationStateKey } from "./operation-gate";
import {
	applyCloseTabUpdate,
	applyOpenTabUpdate,
	applyRestoreTabsUpdate,
	applySetActiveFailure,
	applySetActiveUpdate,
	closeTabRequestArgs,
	createInitialShellModel,
	findActiveTab,
	planTabNavUpdate,
	RepositoryShellMessage,
	RepositoryShellModel,
} from "./repository-shell-model";
import {
	openRepositoryButtonRef,
	renderRepositoryShell,
	tabButtonRef,
} from "./repository-shell-view";
import { RepositoryTabsIpc, type RepositoryTabsService } from "./tabs-ipc";

function ipcCommandHandler<Args, A>(
	run: (
		ipc: RepositoryTabsService,
		args: Args,
	) => Effect.Effect<A, CommandError>,
	onSuccess: (value: A, args: Args) => RepositoryShellMessage,
	onFailure: (error: CommandError, args: Args) => RepositoryShellMessage,
) {
	return Effect.gen(function* () {
		const ipc = yield* RepositoryTabsIpc;
		return (args: Args) =>
			run(ipc, args).pipe(
				Effect.match({
					onSuccess: (value) => onSuccess(value, args),
					onFailure: (error) => onFailure(error, args),
				}),
			);
	});
}

export class LoadEnvironment extends Command.Service<LoadEnvironment>()(
	"repository-tabs/LoadEnvironment",
	{ args: {}, success: RepositoryShellMessage },
) {
	static readonly layer = this.toLayer(
		ipcCommandHandler(
			(ipc) => ipc.getExecutables,
			(executables) =>
				RepositoryShellMessage.SucceededLoadEnvironment({ executables }),
			(error) => RepositoryShellMessage.FailedLoadEnvironment({ error }),
		),
	);
}

export class RestoreTabs extends Command.Service<RestoreTabs>()(
	"repository-tabs/RestoreTabs",
	{ args: {}, success: RepositoryShellMessage },
) {
	static readonly layer = this.toLayer(
		ipcCommandHandler(
			(ipc) => ipc.restoreTabs,
			(snapshot) => RepositoryShellMessage.SucceededRestoreTabs({ snapshot }),
			(error) => RepositoryShellMessage.FailedRestoreTabs({ error }),
		),
	);
}

export class PickRepositoryFolder extends Command.Service<PickRepositoryFolder>()(
	"repository-tabs/PickRepositoryFolder",
	{ args: {}, success: RepositoryShellMessage },
) {
	static readonly layer = this.toLayer(
		ipcCommandHandler(
			(ipc) => ipc.pickFolder,
			(path) => RepositoryShellMessage.CompletedPickFolder({ path }),
			(error) => RepositoryShellMessage.FailedPickFolder({ error }),
		),
	);
}

export class OpenRepositoryTab extends Command.Service<OpenRepositoryTab>()(
	"repository-tabs/OpenRepositoryTab",
	{ args: { path: Schema.String }, success: RepositoryShellMessage },
) {
	static readonly layer = this.toLayer(
		ipcCommandHandler(
			(ipc, { path }: { readonly path: string }) => ipc.openTab(path),
			(snapshot) => RepositoryShellMessage.SucceededOpenTab({ snapshot }),
			(error) => RepositoryShellMessage.FailedOpenTab({ error }),
		),
	);
}

interface CloseTabArgs {
	readonly tabId: string;
	readonly activeTabId: string | null;
	readonly selectionRevision: number | null;
}

export class CloseRepositoryTab extends Command.Service<CloseRepositoryTab>()(
	"repository-tabs/CloseRepositoryTab",
	{
		args: {
			tabId: Schema.String,
			activeTabId: Schema.NullOr(Schema.String),
			selectionRevision: Schema.NullOr(Schema.Finite),
		},
		success: RepositoryShellMessage,
	},
) {
	static readonly layer = this.toLayer(
		ipcCommandHandler(
			(ipc, args: CloseTabArgs) =>
				ipc.closeTab(args.tabId, args.activeTabId, args.selectionRevision),
			(snapshot, { tabId }) =>
				RepositoryShellMessage.SucceededCloseTab({ snapshot, tabId }),
			(error, { tabId }) =>
				RepositoryShellMessage.FailedCloseTab({ error, tabId }),
		),
	);
}

export class SetActiveTab extends Command.Service<SetActiveTab>()(
	"repository-tabs/SetActiveTab",
	{
		args: { tabId: Schema.String, revision: Schema.Finite },
		success: RepositoryShellMessage,
	},
) {
	static readonly layer = this.toLayer(
		ipcCommandHandler(
			(ipc, args: { readonly tabId: string; readonly revision: number }) =>
				ipc.setActiveTab(args.tabId, args.revision),
			(snapshot, { revision }) =>
				RepositoryShellMessage.SucceededSetActiveTab({ snapshot, revision }),
			(error, { revision }) =>
				RepositoryShellMessage.FailedSetActiveTab({ error, revision }),
		),
	);
}

const menuActionsStream = Stream.unwrap(
	Effect.gen(function* () {
		const ipc = yield* RepositoryTabsIpc;
		return ipc.menuActions.pipe(
			Stream.map((action) =>
				action === "openRepository"
					? RepositoryShellMessage.RequestedOpenRepository()
					: RepositoryShellMessage.RequestedCloseActiveTab(),
			),
		);
	}),
);

function makeFocusCommand(targetTabId: string | null) {
	return HtmlCommand.Focus.make({
		ref:
			targetTabId !== null
				? tabButtonRef(targetTabId)
				: openRepositoryButtonRef,
	}).pipe(Command.asNoop);
}

export const RepositoryShellNoDeps = Html.component({
	name: "RepositoryShell",
	model: RepositoryShellModel,
	message: RepositoryShellMessage,
	reads: { operations: OperationStateKey },
}).make({
	init: ($) => $.set(createInitialShellModel()).run(LoadEnvironment.make({})),
	update: {
		SucceededLoadEnvironment: ($, { executables }) =>
			executables.git === null
				? $.evolve({ phase: "missingGit", shellError: null })
				: $.run(RestoreTabs.make({})),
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
	view: (h, model) => renderRepositoryShell(h, model, h.reads.operations),
});

export const RepositoryShell = RepositoryShellNoDeps.pipe(
	Component.provide(
		Layer.mergeAll(
			LoadEnvironment.layer,
			RestoreTabs.layer,
			PickRepositoryFolder.layer,
			OpenRepositoryTab.layer,
			CloseRepositoryTab.layer,
			SetActiveTab.layer,
		).pipe(Layer.provideMerge(RepositoryTabsIpc.layerTauri)),
	),
);
