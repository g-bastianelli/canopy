import { ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { z } from "zod";
import tauriConfig from "../src-tauri/tauri.conf.json" with { type: "json" };

const root = fileURLToPath(new URL("..", import.meta.url));
const target = join(root, "src-tauri", "target", "macos-smoke");
const binary = join(target, "debug", "canopy");
const loopback = "127.0.0.1";
const elementKey = "element-6066-11e4-a52e-4f735466cecf";
const elements = z.array(z.object({ [elementKey]: z.string() }));
const status = z.object({ ready: z.boolean() });
const session = z.object({ sessionId: z.string() });

await smoke();

async function smoke() {
	strictEqual(
		process.platform,
		"darwin",
		"The native smoke test requires macOS",
	);
	await buildApp();

	const artifactsRoot = join(target, "artifacts");
	await mkdir(artifactsRoot, { recursive: true });
	const artifacts = await mkdtemp(join(artifactsRoot, "run-"));
	const port = await selectPort();
	const origin = `http://${loopback}:${port}`;
	const app = startApp(port, join(artifacts, "app.log"));
	const closed = new Promise<void>((resolve) => {
		app.once("close", () => resolve());
	});
	const stopApp = () => {
		if (app.exitCode === null && app.signalCode === null) app.kill("SIGTERM");
	};
	process.once("SIGINT", stopApp);
	process.once("SIGTERM", stopApp);

	let sessionPath: string | undefined;
	try {
		await once(app, "spawn");
		await waitForWebDriver(origin, app);
		const { sessionId } = await webdriver(origin, "/session", session, {
			capabilities: { alwaysMatch: {} },
		});
		const currentSession = `/session/${encodeURIComponent(sessionId)}`;
		sessionPath = currentSession;
		const heading = await pollUntil(Date.now() + 5000, async () => {
			const [element] = await webdriver(
				origin,
				`${currentSession}/elements`,
				elements,
				{
					using: "css selector",
					value: "main h1",
				},
			);
			return element;
		});
		ok(heading, "The macOS window did not render a main heading");
		const elementPath = `${currentSession}/element/${encodeURIComponent(heading[elementKey])}`;
		strictEqual(
			await webdriver(origin, `${elementPath}/displayed`, z.boolean()),
			true,
		);
		strictEqual(
			await webdriver(origin, `${elementPath}/text`, z.string()),
			"Canopy",
		);
		process.stdout.write(
			"Canopy rendered its main heading in the macOS window.\n",
		);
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

async function buildApp() {
	const localBin = join(root, "node_modules", ".bin");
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
	const build = spawn(
		process.execPath,
		[
			join(localBin, "tauri"),
			"build",
			"--debug",
			"--no-bundle",
			"--features",
			"macos-smoke",
			"--config",
			JSON.stringify(config),
			"--",
			"--locked",
		],
		{
			cwd: root,
			env: {
				...process.env,
				CARGO_TARGET_DIR: target,
				PATH: `${localBin}:${process.env.PATH ?? ""}`,
			},
			stdio: "inherit",
		},
	);
	await new Promise<void>((resolve, reject) => {
		build.once("error", reject);
		build.once("exit", (code, signal) => {
			if (code === 0) resolve();
			else
				reject(
					new Error(
						`Failed to build Canopy for the macOS smoke test (${code ?? signal})`,
					),
				);
		});
	});
}

async function selectPort() {
	const server = createServer().listen(0, loopback);
	await once(server, "listening");
	const address = server.address();
	const closed = once(server, "close");
	server.close();
	await closed;
	ok(
		address && typeof address === "object",
		"Unable to allocate a loopback port",
	);
	return address.port;
}

function startApp(port: number, logPath: string) {
	const log = openSync(logPath, "w");
	try {
		return spawn(binary, {
			cwd: root,
			env: { ...process.env, TAURI_WEBDRIVER_PORT: String(port) },
			stdio: ["ignore", log, log],
			timeout: 60_000,
			killSignal: "SIGKILL",
		});
	} finally {
		closeSync(log);
	}
}

async function waitForWebDriver(
	origin: string,
	app: ReturnType<typeof startApp>,
) {
	let cause: unknown;
	const ready = await pollUntil(Date.now() + 15_000, async () => {
		if (app.exitCode !== null || app.signalCode !== null) {
			throw new Error(
				`Canopy closed before its WebDriver was ready (${app.exitCode ?? app.signalCode})`,
			);
		}
		try {
			if ((await webdriver(origin, "/status", status)).ready) return true;
		} catch (error) {
			cause = error;
		}
		return undefined;
	});
	if (!ready)
		throw new Error("Canopy WebDriver did not become ready", { cause });
}

async function pollUntil<T>(
	deadline: number,
	check: () => Promise<T | undefined>,
): Promise<T | undefined> {
	const ready = await check();
	if (ready !== undefined || Date.now() >= deadline) return ready;
	await delay(100);
	return pollUntil(deadline, check);
}

async function webdriver<T>(
	origin: string,
	path: string,
	payload: z.ZodType<T>,
	body?: Record<string, unknown>,
) {
	const url = new URL(path, origin);
	const signal = AbortSignal.timeout(8000);
	const response =
		body === undefined
			? await fetch(url, { signal })
			: await fetch(url, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
					signal,
				});
	const result: unknown = await response.json();
	if (!response.ok) {
		throw new Error(
			`WebDriver ${path} returned ${response.status}: ${JSON.stringify(result)}`,
		);
	}
	return z.object({ value: payload }).parse(result).value;
}
