import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	CommandError,
	GraphSnapshot,
	HistoryPage,
	RepositoryId,
} from "../ipc/bindings";
import { toCommandError } from "../ipc/command-error";
import { GraphSnapshotSchema, HistoryPageSchema } from "./graph-ipc-schemas";
import { markGraphDataReceived, markGraphLoadStart } from "./graph-timing";

export interface GraphTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
}

export interface GraphService {
	readonly getGraphSnapshot: (
		repositoryId: RepositoryId,
		pageSize?: number,
	) => Effect.Effect<GraphSnapshot, CommandError>;
	readonly getGraphHistoryPage: (
		repositoryId: RepositoryId,
		offset: number,
		pageSize?: number,
	) => Effect.Effect<HistoryPage, CommandError>;
}

export function makeGraphService(transport: GraphTransport): GraphService {
	function invokeAndDecode<
		S extends Schema.Top & { readonly DecodingServices: never },
	>(
		command: string,
		schema: S,
		fallbackMessage: string,
		args: Record<string, unknown>,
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
		getGraphSnapshot: (repositoryId, pageSize) =>
			Effect.sync(() => {
				markGraphLoadStart(repositoryId);
			}).pipe(
				Effect.flatMap(() =>
					invokeAndDecode(
						"get_graph_snapshot",
						GraphSnapshotSchema,
						"Failed to load repository graph.",
						{ repositoryId, pageSize: pageSize ?? null },
					),
				),
				Effect.tap(() =>
					Effect.sync(() => {
						markGraphDataReceived(repositoryId);
					}),
				),
			),
		getGraphHistoryPage: (repositoryId, offset, pageSize) =>
			invokeAndDecode(
				"get_graph_history_page",
				HistoryPageSchema,
				"Failed to load older commit history.",
				{ repositoryId, offset, pageSize: pageSize ?? null },
			),
	};
}

export class GraphIpc extends Context.Service<GraphIpc, GraphService>()(
	"canopy/graph/GraphIpc",
) {
	static readonly layerTauri = Layer.succeed(
		GraphIpc,
		GraphIpc.of(
			makeGraphService({
				invoke: (command, args) => tauriInvoke(command, args),
			}),
		),
	);
}
