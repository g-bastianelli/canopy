import { it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { App } from "./app";

it.effect("shows the Canopy title on the startup screen", () =>
	Effect.gen(function* () {
		const scene = yield* HtmlScene.make(App, {});
		scene
			.expect(HtmlLocator.role("heading", { name: "Canopy", level: 1 }))
			.toExist();
	}),
);
