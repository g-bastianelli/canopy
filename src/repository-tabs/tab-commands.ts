import { Effect, Layer, Schema, Stream } from "effect";
import { Command } from "effect/ui";
import type { CommandError } from "../ipc/bindings";
import {
	FetchAllRemotes,
	PullCurrentBranch,
	PushCurrentBranch,
	SyncIpc,
} from "../sync";
import { WorktreeIpc } from "../worktrees";
import { RepositoryShellMessage } from "./repository-shell-model";
import { RepositoryTabsIpc, type RepositoryTabsService } from "./tabs-ipc";
import { OpenWorktree } from "./worktree-shell";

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

export const menuActionsStream = Stream.unwrap(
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

export const repositoryShellLayer = Layer.mergeAll(
	LoadEnvironment.layer,
	RestoreTabs.layer,
	PickRepositoryFolder.layer,
	OpenRepositoryTab.layer,
	CloseRepositoryTab.layer,
	SetActiveTab.layer,
	OpenWorktree.layer,
	FetchAllRemotes.layer,
	PullCurrentBranch.layer,
	PushCurrentBranch.layer,
).pipe(
	Layer.provideMerge(
		Layer.mergeAll(
			RepositoryTabsIpc.layerTauri,
			WorktreeIpc.layerTauri,
			SyncIpc.layerTauri,
		),
	),
);
