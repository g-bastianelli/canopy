import { Layer, Schema } from "effect";
import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import {
	PullRequestsIpc,
	PullRequestStateProvider,
	RefreshPullRequests,
} from "./pull-requests";
import {
	OperationStateProvider,
	RepositoryShell,
	RepositoryTabsIpc,
} from "./repository-tabs";
import { SyncIpc, SyncStateProvider } from "./sync";
import { UpdateBanner } from "./updater";

export const App = Html.component({
	name: "App",
	model: Schema.Struct({}),
	message: Schema.Never,
})
	.make({
		init: () => ({}),
		update: ($) => $.model,
		view: (h) =>
			OperationStateProvider(h, {
				view: () =>
					SyncStateProvider(h, {
						view: () =>
							PullRequestStateProvider(h, {
								view: () =>
									h.div
										.class("app-root")
										.children(UpdateBanner(h, {}), RepositoryShell(h, {})),
							}),
					}),
			}),
	})
	.pipe(
		Component.provide(
			Layer.mergeAll(
				RepositoryTabsIpc.layerTauri,
				SyncIpc.layerTauri,
				RefreshPullRequests.layer.pipe(
					Layer.provideMerge(PullRequestsIpc.layerTauri),
				),
			),
		),
	);
