import { Schema } from "effect";
import { Html } from "effect/ui/html";
import canopyLogo from "../src-tauri/icons/canopy.svg";
import canopyWordmark from "./canopy-wordmark.svg";
import { UpdateBanner } from "./updater";

export const App = Html.component({
	name: "App",
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		h.main
			.class("app")
			.children(
				UpdateBanner(h, {}),
				h.div
					.class("app-brand")
					.children(
						h.img
							.attr("src", canopyLogo)
							.attr("alt", "")
							.attr("width", "96")
							.attr("height", "96"),
						h.h1.children(
							h.img
								.attr("src", canopyWordmark)
								.attr("alt", "Canopy")
								.attr("width", "284")
								.attr("height", "82"),
						),
					),
			),
});
