import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { Context, Effect, Layer, Schema, type Stream } from "effect";
import type {
	CommandError,
	FetchResult,
	PullExplicitTarget,
	PullResult,
	PullStrategy,
	PullTarget,
	PushMode,
	PushResult,
	PushTarget,
	RepositoryId,
} from "../ipc/bindings";
import { makeSyncEventsStream, type SyncTransport } from "./sync-events-stream";
import {
	FetchResultSchema,
	PullResultSchema,
	PullTargetSchema,
	PushResultSchema,
	PushTargetSchema,
	type SyncEvent,
	toCommandError,
} from "./sync-ipc-schemas";

export type { SyncTransport };

export interface SyncService {
	readonly fetchAll: (
		repositoryId: RepositoryId,
	) => Effect.Effect<FetchResult, CommandError>;
	readonly pullCurrentBranch: (
		repositoryId: RepositoryId,
		strategy: PullStrategy,
		expectedBranchIdentity?: string | null,
		expectedUpstreamIdentity?: string | null,
		explicitTarget?: PullExplicitTarget | null,
	) => Effect.Effect<PullResult, CommandError>;
	readonly getPullTarget: (
		repositoryId: RepositoryId,
	) => Effect.Effect<PullTarget, CommandError>;
	readonly pushCurrentBranch: (
		repositoryId: RepositoryId,
		mode: PushMode,
	) => Effect.Effect<PushResult, CommandError>;
	readonly getPushTarget: (
		repositoryId: RepositoryId,
	) => Effect.Effect<PushTarget, CommandError>;
	readonly syncEvents: Stream.Stream<SyncEvent>;
}

export function makeSyncService(transport: SyncTransport): SyncService {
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

	return {
		fetchAll: (repositoryId) =>
			invokeAndDecode(
				"fetch_all",
				FetchResultSchema,
				"Failed to fetch remotes.",
				{ repositoryId },
			),
		pullCurrentBranch: (
			repositoryId,
			strategy,
			expectedBranchIdentity = null,
			expectedUpstreamIdentity = null,
			explicitTarget = null,
		) =>
			invokeAndDecode(
				"pull_current_branch",
				PullResultSchema,
				"Failed to pull current branch.",
				{
					repositoryId,
					strategy,
					expectedBranchIdentity,
					expectedUpstreamIdentity,
					explicitTarget,
				},
			),
		getPullTarget: (repositoryId) =>
			invokeAndDecode(
				"get_pull_target",
				PullTargetSchema,
				"Failed to read pull target.",
				{ repositoryId },
			),
		pushCurrentBranch: (repositoryId, mode) =>
			invokeAndDecode(
				"push_current_branch",
				PushResultSchema,
				"Failed to push current branch.",
				{ repositoryId, mode },
			),
		getPushTarget: (repositoryId) =>
			invokeAndDecode(
				"get_push_target",
				PushTargetSchema,
				"Failed to read push target.",
				{ repositoryId },
			),
		syncEvents: makeSyncEventsStream(transport),
	};
}

export class SyncIpc extends Context.Service<SyncIpc, SyncService>()(
	"canopy/sync/SyncIpc",
) {
	static readonly layerTauri = Layer.succeed(
		SyncIpc,
		SyncIpc.of(
			makeSyncService({
				invoke: (command, args) => tauriInvoke(command, args),
				listen: (event, handler) =>
					tauriListen(event, (tauriEvent) => {
						handler(tauriEvent.payload);
					}),
			}),
		),
	);
}
