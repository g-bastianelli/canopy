import { Effect, Schema } from "effect";
import { Command } from "effect/ui";
import type {
	PullExplicitTarget,
	PullStrategy,
	PushMode,
} from "../ipc/bindings";
import { SyncIpc } from "./sync-ipc";
import {
	CommandErrorSchema,
	FetchResultSchema,
	PullExplicitTargetSchema,
	PullResultSchema,
	PullStrategySchema,
	PushModeSchema,
	PushResultSchema,
} from "./sync-ipc-schemas";

export class FetchAllRemotes extends Command.Service<FetchAllRemotes>()(
	"sync/FetchAllRemotes",
	{
		args: { repositoryId: Schema.String },
		success: FetchResultSchema,
		error: CommandErrorSchema,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* SyncIpc;
			return (args: { readonly repositoryId: string }) =>
				ipc.fetchAll(args.repositoryId);
		}),
	);
}

export class PullCurrentBranch extends Command.Service<PullCurrentBranch>()(
	"sync/PullCurrentBranch",
	{
		args: {
			repositoryId: Schema.String,
			strategy: PullStrategySchema,
			expectedBranchIdentity: Schema.NullOr(Schema.String),
			expectedUpstreamIdentity: Schema.NullOr(Schema.String),
			explicitTarget: Schema.NullOr(PullExplicitTargetSchema),
		},
		success: PullResultSchema,
		error: CommandErrorSchema,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* SyncIpc;
			return (args: {
				readonly repositoryId: string;
				readonly strategy: PullStrategy;
				readonly expectedBranchIdentity: string | null;
				readonly expectedUpstreamIdentity: string | null;
				readonly explicitTarget: PullExplicitTarget | null;
			}) =>
				ipc.pullCurrentBranch(
					args.repositoryId,
					args.strategy,
					args.expectedBranchIdentity,
					args.expectedUpstreamIdentity,
					args.explicitTarget,
				);
		}),
	);
}

export class PushCurrentBranch extends Command.Service<PushCurrentBranch>()(
	"sync/PushCurrentBranch",
	{
		args: {
			repositoryId: Schema.String,
			mode: PushModeSchema,
		},
		success: PushResultSchema,
		error: CommandErrorSchema,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* SyncIpc;
			return (args: {
				readonly repositoryId: string;
				readonly mode: PushMode;
			}) => ipc.pushCurrentBranch(args.repositoryId, args.mode);
		}),
	);
}
