import { Effect, Schema } from "effect";
import { Command } from "effect/ui";
import { PullRequestsIpc } from "./pull-requests-ipc";
import {
	CommandErrorSchema,
	PullRequestLookupResultSchema,
} from "./pull-requests-ipc-schemas";

export class RefreshPullRequests extends Command.Service<RefreshPullRequests>()(
	"pull-requests/RefreshPullRequests",
	{
		args: {
			repositoryId: Schema.String,
			triggerRevision: Schema.Finite,
		},
		success: PullRequestLookupResultSchema,
		error: CommandErrorSchema,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* PullRequestsIpc;
			return (args: {
				readonly repositoryId: string;
				readonly triggerRevision: number;
			}) => ipc.getPullRequests(args.repositoryId);
		}),
	);
}

export class OpenPullRequestUrl extends Command.Service<OpenPullRequestUrl>()(
	"pull-requests/OpenPullRequestUrl",
	{
		args: {
			url: Schema.String,
		},
		success: Schema.Void,
		error: CommandErrorSchema,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* PullRequestsIpc;
			return (args: { readonly url: string }) =>
				ipc.openPullRequestUrl(args.url);
		}),
	);
}
