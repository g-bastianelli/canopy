import { it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { App } from "./app";

it.effect("shows the Canopy title on the startup screen", () =>
	Effect.gen(function* () {
		const play = yield* HtmlPlay.make(App, {});
		yield* play
			.expect(HtmlLocator.role("heading", { name: "Canopy", level: 1 }))
			.toExist();
	}).pipe(Effect.provide(TestHost.layer())),
);
