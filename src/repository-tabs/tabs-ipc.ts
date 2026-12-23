import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { open as tauriOpenDialog } from "@tauri-apps/plugin-dialog";
import { Context, Effect, Layer, Option, Queue, Schema, Stream } from "effect";
import {
	clearPendingOpenTiming,
	markOpenRepositoryStart,
	pairOpenedRepository,
} from "../graph";
import {
	type CommandError,
	type ExecutablesInfo,
	MENU_EVENTS,
	REPOSITORY_EVENTS,
	type SelectionSessionId,
	type TabId,
	type TabsSnapshot,
} from "../ipc/bindings";
import {
	CommandErrorSchema,
	ExecutablesInfoSchema,
	hasOperationFields,
	isOperationStartedEvent,
	isRecord,
	type MenuActionEvent,
	OperationLifecycleEvent,
	SelectionSessionIdSchema,
	TabEntrySchema,
	TabsSnapshotSchema,
	toCommandError,
} from "./tabs-ipc-schemas";

export {
	CommandErrorSchema,
	ExecutablesInfoSchema,
	OperationLifecycleEvent,
	TabEntrySchema,
	TabsSnapshotSchema,
	toCommandError,
};

export interface RepositoryTabsTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
	readonly listen: (
		event: string,
		handler: (payload: unknown) => void,
	) => Promise<() => void | Promise<void>>;
	readonly pickDirectory: () => Promise<string | null>;
}

export interface RepositoryTabsService {
	readonly selectionSession: Effect.Effect<SelectionSessionId, CommandError>;
	readonly getExecutables: Effect.Effect<ExecutablesInfo, CommandError>;
	readonly restoreTabs: Effect.Effect<TabsSnapshot, CommandError>;
	readonly pickFolder: Effect.Effect<string | null, CommandError>;
	readonly openTab: (path: string) => Effect.Effect<TabsSnapshot, CommandError>;
	readonly closeTab: (
		tabId: TabId,
		activeTabId: TabId | null,
		selectionRevision: number | null,
	) => Effect.Effect<TabsSnapshot, CommandError>;
	readonly setActiveTab: (
		tabId: TabId,
		selectionRevision: number,
	) => Effect.Effect<TabsSnapshot, CommandError>;
	readonly menuActions: Stream.Stream<MenuActionEvent>;
	readonly operationEvents: Stream.Stream<OperationLifecycleEvent>;
}

export function makeRepositoryTabsService(
	transport: RepositoryTabsTransport,
): RepositoryTabsService {
	let selectionSession: SelectionSessionId | null = null;

	function invokeAndDecode<
		S extends Schema.Top & { readonly DecodingServices: never },
	>(
		command: string,
		schema: S,
		fallbackMessage: string,
		args?: Record<string, unknown>,
	): Effect.Effect<S["Type"], CommandError> {
		return Effect.tryPromise({
			try: () => transport.invoke(command, args),
			catch: (cause) => toCommandError(cause, fallbackMessage),
		}).pipe(
			Effect.flatMap((raw) =>
				Effect.fromOption(Schema.decodeUnknownOption(schema)(raw)).pipe(
					Effect.mapError(() =>
						toCommandError(
							`Unexpected IPC response from \`${command}\`.`,
							fallbackMessage,
						),
					),
				),
			),
		);
	}

	function subscribeEvent<A>(
		event: string,
		accept: (payload: unknown) => A | null,
		queue: Queue.Enqueue<A>,
	) {
		return Effect.acquireRelease(
			Effect.tryPromise(() =>
				transport.listen(event, (payload) => {
					const mapped = accept(payload);
					if (mapped !== null) {
						Queue.offerUnsafe(queue, mapped);
					}
				}),
			).pipe(
				Effect.catch((error) =>
					Effect.logWarning("Failed to subscribe to repository shell event", {
						event,
						cause: error.cause,
					}).pipe(Effect.as(() => {})),
				),
			),
			(unlisten) =>
				Effect.tryPromise(() => Promise.resolve(unlisten())).pipe(
					Effect.catch((error) =>
						Effect.logWarning(
							"Failed to unsubscribe from repository shell event",
							{ event, cause: error.cause },
						),
					),
				),
		);
	}

	const menuActions = Stream.callback<MenuActionEvent>(
		Effect.fnUntraced(function* (queue) {
			yield* subscribeEvent<MenuActionEvent>(
				MENU_EVENTS.openRepository,
				() => "openRepository",
				queue,
			);
			yield* subscribeEvent<MenuActionEvent>(
				MENU_EVENTS.closeTab,
				() => "closeTab",
				queue,
			);
		}),
	);

	const ensureSelectionSession: Effect.Effect<
		SelectionSessionId,
		CommandError
	> = Effect.suspend(() =>
		selectionSession !== null
			? Effect.succeed(selectionSession)
			: invokeAndDecode(
					"get_selection_session",
					SelectionSessionIdSchema,
					"Failed to read tab session.",
				).pipe(
					Effect.tap((session) =>
						Effect.sync(() => {
							selectionSession = session;
						}),
					),
				),
	);

	const operationEvents = Stream.callback<OperationLifecycleEvent>(
		Effect.fnUntraced(function* (queue) {
			// Subscribe to finishes before starts so an operation that starts and
			// ends between listener registrations never orphans as running once
			// get_running_operations hydrates active state.
			yield* subscribeEvent(
				REPOSITORY_EVENTS.operationFinished,
				(payload) => {
					if (!isRecord(payload)) {
						return null;
					}
					const succeeded = payload["succeeded"];
					return typeof succeeded === "boolean" && hasOperationFields(payload)
						? OperationLifecycleEvent.Finished({ ...payload, succeeded })
						: null;
				},
				queue,
			);
			yield* subscribeEvent(
				REPOSITORY_EVENTS.operationStarted,
				(payload) =>
					isOperationStartedEvent(payload)
						? OperationLifecycleEvent.Started(payload)
						: null,
				queue,
			);
			// Read after listening so any operation active before mount or reload
			// initializes the gate without missing transitions.
			const running = yield* Effect.tryPromise(() =>
				transport.invoke("get_running_operations"),
			).pipe(Effect.orElseSucceed(() => []));
			if (Array.isArray(running)) {
				for (const item of running) {
					if (isOperationStartedEvent(item)) {
						Queue.offerUnsafe(queue, OperationLifecycleEvent.Started(item));
					}
				}
			}
		}),
	);

	return {
		selectionSession: ensureSelectionSession,
		getExecutables: invokeAndDecode(
			"get_executables",
			ExecutablesInfoSchema,
			"Failed to inspect installed executables.",
		),
		restoreTabs: ensureSelectionSession.pipe(
			Effect.flatMap(() =>
				invokeAndDecode(
					"restore_tabs",
					TabsSnapshotSchema,
					"Failed to restore open tabs.",
				),
			),
		),
		pickFolder: Effect.tryPromise({
			try: () => transport.pickDirectory(),
			catch: (cause) =>
				toCommandError(cause, "Could not open the folder picker."),
		}),
		openTab: (path) =>
			Effect.sync(() => markOpenRepositoryStart()).pipe(
				Effect.flatMap((startMark) =>
					ensureSelectionSession.pipe(
						Effect.ignore,
						Effect.andThen(
							invokeAndDecode(
								"open_tab",
								TabsSnapshotSchema,
								`Could not open \`${path}\`.`,
								{ path },
							).pipe(
								Effect.tap((snapshot) =>
									Effect.sync(() => {
										const active = snapshot.tabs.find(
											(tab) => tab.id === snapshot.activeTabId,
										);
										pairOpenedRepository(
											startMark,
											active?.status === "open" ? active.repository.id : null,
										);
									}),
								),
								Effect.tapError(() =>
									Effect.sync(() => {
										clearPendingOpenTiming(startMark);
									}),
								),
							),
						),
					),
				),
			),
		closeTab: (tabId, activeTabId, selectionRevision) => {
			if (activeTabId === null || selectionRevision === null) {
				return invokeAndDecode(
					"close_tab",
					TabsSnapshotSchema,
					"Could not close the tab.",
					{
						tabId,
						activeTabId: null,
						selectionRevision: null,
						selectionSession: null,
					},
				);
			}
			// Keep close available even if `get_selection_session` fails after a
			// startup failure: drop the pending hint rather than blocking tab close.
			return ensureSelectionSession.pipe(
				Effect.option,
				Effect.flatMap((maybeSession) =>
					invokeAndDecode(
						"close_tab",
						TabsSnapshotSchema,
						"Could not close the tab.",
						Option.match(maybeSession, {
							onNone: () => ({
								tabId,
								activeTabId: null,
								selectionRevision: null,
								selectionSession: null,
							}),
							onSome: (session) => ({
								tabId,
								activeTabId,
								selectionRevision,
								selectionSession: session,
							}),
						}),
					),
				),
			);
		},
		setActiveTab: (tabId, selectionRevision) =>
			ensureSelectionSession.pipe(
				Effect.flatMap((session) =>
					invokeAndDecode(
						"set_active_tab",
						TabsSnapshotSchema,
						"Could not switch tabs.",
						{ tabId, selectionRevision, selectionSession: session },
					),
				),
			),
		menuActions,
		operationEvents,
	};
}

export class RepositoryTabsIpc extends Context.Service<
	RepositoryTabsIpc,
	RepositoryTabsService
>()("canopy/repository-tabs/RepositoryTabsIpc") {
	static readonly layerTauri = Layer.succeed(
		RepositoryTabsIpc,
		RepositoryTabsIpc.of(
			makeRepositoryTabsService({
				invoke: (command, args) => tauriInvoke(command, args),
				listen: (event, handler) =>
					tauriListen(event, (tauriEvent) => {
						handler(tauriEvent.payload);
					}),
				pickDirectory: () =>
					tauriOpenDialog({
						directory: true,
						multiple: false,
						title: "Open Repository",
					}),
			}),
		),
	);
}
