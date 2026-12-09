import { ok, strictEqual } from "node:assert/strict";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { inspect } from "node:util";
import { z } from "zod";
import tauriConfig from "../src-tauri/tauri.conf.json" with { type: "json" };
import {
	elementKey,
	elements,
	loopback,
	pollUntil,
	root,
	rustHostTarget,
	selectPort,
	session,
	startApp,
	tauri,
	waitForWebDriver,
	webdriver,
} from "./native-app";

const target = join(root, "src-tauri", "target", "macos-smoke");

await smoke();

async function smoke() {
	strictEqual(
		process.platform,
		"darwin",
		"The native smoke test requires macOS",
	);
	const buildTarget = rustHostTarget();
	await buildApp(buildTarget);
	const binary = join(target, buildTarget, "debug", "canopy");

	const artifactsRoot = join(target, "artifacts");
	await mkdir(artifactsRoot, { recursive: true });
	if ((await smokeWindow(binary, artifactsRoot)) === "passed") return;
	if ((await smokeWindow(binary, artifactsRoot)) === "port-in-use") {
		throw new Error(
			`Both WebDriver ports were claimed. Diagnostics: ${artifactsRoot}`,
		);
	}
}

async function smokeWindow(
	binary: string,
	artifactsRoot: string,
): Promise<"passed" | "port-in-use"> {
	const artifacts = await mkdtemp(join(artifactsRoot, "run-"));
	const port = await selectPort();
	const origin = `http://${loopback}:${port}`;
	const app = startApp(binary, port, join(artifacts, "app.log"));
	const closed = new Promise<void>((resolve) => {
		app.once("close", () => resolve());
		app.once("error", () => {
			if (app.pid === undefined) resolve();
		});
	});
	const stopApp = () => {
		if (
			app.pid !== undefined &&
			app.exitCode === null &&
			app.signalCode === null
		) {
			app.kill("SIGTERM");
		}
	};
	process.once("SIGINT", stopApp);
	process.once("SIGTERM", stopApp);

	let sessionPath: string | undefined;
	try {
		await once(app, "spawn");
		if ((await waitForWebDriver(origin, port, app)) === "port-in-use") {
			await writeFile(
				join(artifacts, "failure.log"),
				`WebDriver port ${port} belongs to another process.\n`,
			);
			return "port-in-use";
		}
		const { sessionId } = await webdriver(origin, "/session", session, {
			capabilities: { alwaysMatch: {} },
		});
		const currentSession = `/session/${encodeURIComponent(sessionId)}`;
		sessionPath = currentSession;
		let wordmarkError: unknown;
		const elementPath = await pollUntil(Date.now() + 5000, async () => {
			try {
				const matches = await webdriver(
					origin,
					`${currentSession}/elements`,
					elements,
					{
						using: "css selector",
						value: "main h1 img",
					},
				);
				const element = matches.at(0);
				if (!element) return undefined;

				const path = `${currentSession}/element/${encodeURIComponent(element[elementKey])}`;
				const complete = await webdriver(
					origin,
					`${path}/property/complete`,
					z.boolean(),
				);
				return complete ? path : undefined;
			} catch (error) {
				wordmarkError = error;
				return undefined;
			}
		});
		if (!elementPath) {
			throw new Error(
				"The macOS window did not finish loading the Canopy wordmark",
				{ cause: wordmarkError },
			);
		}
		const naturalWidth = await webdriver(
			origin,
			`${elementPath}/property/naturalWidth`,
			z.number(),
		);
		ok(naturalWidth > 0, "The Canopy wordmark image failed to decode");
		strictEqual(
			await webdriver(origin, `${elementPath}/displayed`, z.boolean()),
			true,
		);
		strictEqual(
			await webdriver(origin, `${elementPath}/attribute/alt`, z.string()),
			"Canopy",
		);
		process.stdout.write("Canopy rendered its wordmark in the macOS window.\n");
		return "passed";
	} catch (error) {
		const failureLog = join(artifacts, "failure.log");
		await writeFile(failureLog, `${inspect(error)}\n`);
		if (sessionPath) {
			try {
				const screenshot = await webdriver(
					origin,
					`${sessionPath}/screenshot`,
					z.string(),
				);
				await writeFile(join(artifacts, "window.png"), screenshot, "base64");
			} catch (captureError) {
				await appendFile(
					failureLog,
					`Screenshot failed: ${inspect(captureError)}\n`,
				);
			}
		}
		throw new Error(`macOS smoke test failed. Diagnostics: ${artifacts}`, {
			cause: error,
		});
	} finally {
		process.removeListener("SIGINT", stopApp);
		process.removeListener("SIGTERM", stopApp);
		stopApp();
		await closed;
	}
}

async function buildApp(buildTarget: string) {
	const config = {
		identifier: `${tauriConfig.identifier}.smoke`,
		build: {
			beforeBuildCommand:
				"vite build --outDir src-tauri/target/macos-smoke/dist",
			frontendDist: "target/macos-smoke/dist",
		},
		app: {
			windows: tauriConfig.app.windows.map((window) =>
				Object.assign({}, window, { focus: false }),
			),
		},
	};
	await tauri(
		[
			"build",
			"--debug",
			"--no-bundle",
			"--target",
			buildTarget,
			"--features",
			"macos-smoke",
			"--config",
			JSON.stringify(config),
			"--",
			"--locked",
		],
		{ CARGO_TARGET_DIR: target },
	);
}
