import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { openUrl as tauriOpenUrl } from "@tauri-apps/plugin-opener";
import { Context, Effect, Layer, Schema } from "effect";
import type {
	CommandError,
	PullRequestLookupResult,
	RepositoryId,
} from "../ipc/bindings";
import {
	PullRequestLookupResultSchema,
	toCommandError,
} from "./pull-requests-ipc-schemas";

const GITHUB_URL_PREFIX = "https://github.com/";

export interface PullRequestsTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
	readonly openUrl: (url: string) => Promise<void>;
}

export interface PullRequestsService {
	readonly getPullRequests: (
		repositoryId: RepositoryId,
	) => Effect.Effect<PullRequestLookupResult, CommandError>;
	readonly openPullRequestUrl: (
		url: string,
	) => Effect.Effect<void, CommandError>;
}

export function isAllowedPullRequestUrl(url: string): boolean {
	return (
		url.startsWith(GITHUB_URL_PREFIX) && url.length > GITHUB_URL_PREFIX.length
	);
}

export function makePullRequestsService(
	transport: PullRequestsTransport,
): PullRequestsService {
	return {
		getPullRequests: (repositoryId) =>
			Effect.tryPromise({
				try: () => transport.invoke("get_pull_requests", { repositoryId }),
				catch: (cause) =>
					toCommandError(cause, "Failed to look up GitHub pull requests."),
			}).pipe(
				Effect.flatMap((raw) =>
					Effect.fromOption(
						Schema.decodeUnknownOption(PullRequestLookupResultSchema)(raw),
					).pipe(
						Effect.mapError(() =>
							toCommandError(
								"Unexpected IPC response from `get_pull_requests`.",
								"Failed to look up GitHub pull requests.",
							),
						),
					),
				),
			),
		openPullRequestUrl: (url) => {
			if (!isAllowedPullRequestUrl(url)) {
				return Effect.fail(
					toCommandError(
						`Refused to open non-GitHub pull request URL \`${url}\`.`,
						"Failed to open pull request page.",
					),
				);
			}
			return Effect.tryPromise({
				try: () => transport.openUrl(url),
				catch: (cause) =>
					toCommandError(cause, "Failed to open pull request page in browser."),
			});
		},
	};
}

export class PullRequestsIpc extends Context.Service<
	PullRequestsIpc,
	PullRequestsService
>()("canopy/pull-requests/PullRequestsIpc") {
	static readonly layerTauri = Layer.succeed(
		PullRequestsIpc,
		PullRequestsIpc.of(
			makePullRequestsService({
				invoke: (command, args) => tauriInvoke(command, args),
				openUrl: (url) => tauriOpenUrl(url),
			}),
		),
	);
}
