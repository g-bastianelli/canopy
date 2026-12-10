import { Schema } from "effect";
import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import {
	OperationStateProvider,
	RepositoryShell,
	RepositoryTabsIpc,
} from "./repository-tabs";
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
					h.div
						.class("app-root")
						.children(UpdateBanner(h, {}), RepositoryShell(h, {})),
			}),
	})
	.pipe(Component.provide(RepositoryTabsIpc.layerTauri));
