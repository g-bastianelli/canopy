import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { App } from "./app";
import "./main.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element in index.html");

Layer.launch(BrowserHost.mount(App, {}, root)).pipe(
	// `runFork` drops a failed launch silently: log it, as a platform `runMain` does.
	Effect.tapCause(Effect.logError),
	Effect.runFork,
);
