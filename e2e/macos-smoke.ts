import { ok, strictEqual } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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
		let headingError: unknown;
		const heading = await pollUntil(Date.now() + 5000, async () => {
			try {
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
			} catch (error) {
				headingError = error;
				return undefined;
			}
		});
		if (!heading) {
			throw new Error("The macOS window did not render a main heading", {
				cause: headingError,
			});
		}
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

function rustHostTarget(): string {
	const rust = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
	if (rust.status !== 0) {
		throw (
			rust.error ??
			new Error(`Could not read the Rust host target: ${rust.stderr}`)
		);
	}
	const host = /^host: ((?:aarch64|x86_64)-apple-darwin)$/mu.exec(
		rust.stdout,
	)?.[1];
	ok(host, "Rust must target a macOS host");
	return host;
}

async function buildApp(buildTarget: string) {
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
			"--target",
			buildTarget,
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

function startApp(binary: string, port: number, logPath: string) {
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
	port: number,
	app: ReturnType<typeof startApp>,
): Promise<"ready" | "port-in-use"> {
	const pid = app.pid;
	ok(pid !== undefined, "Canopy did not start");
	let cause: unknown;
	const ready = await pollUntil(Date.now() + 15_000, async () => {
		if (app.exitCode !== null || app.signalCode !== null) {
			throw new Error(
				`Canopy closed before its WebDriver was ready (${app.exitCode ?? app.signalCode})`,
			);
		}
		const listener = webDriverListener(port, pid);
		if (listener !== "owned") return listener;
		try {
			if ((await webdriver(origin, "/status", status)).ready) return "ready";
		} catch (error) {
			cause = error;
		}
		return undefined;
	});
	if (!ready)
		throw new Error("Canopy WebDriver did not become ready", { cause });
	return ready;
}

function webDriverListener(
	port: number,
	pid: number,
): "owned" | "port-in-use" | undefined {
	const listener = spawnSync(
		"/usr/sbin/lsof",
		["-nP", "-w", `-i4TCP:${port}`, "-sTCP:LISTEN", "-Fpn"],
		{ encoding: "utf8" },
	);
	if (listener.status === 1 && listener.stderr === "") return undefined;
	if (listener.status !== 0) {
		throw (
			listener.error ??
			new Error(`Could not check WebDriver port ${port}: ${listener.stderr}`)
		);
	}
	let owner: string | undefined;
	const owners = new Set<string>();
	for (const field of listener.stdout.split("\n")) {
		if (field.startsWith("p")) owner = field.slice(1);
		if (owner && (field === `n${loopback}:${port}` || field === `n*:${port}`)) {
			owners.add(owner);
		}
	}
	if (owners.size === 0) return undefined;
	return owners.size === 1 && owners.has(String(pid)) ? "owned" : "port-in-use";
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
	if (!response.ok) {
		throw new Error(
			`WebDriver ${path} returned ${response.status}: ${await response.text()}`,
		);
	}
	const result: unknown = await response.json();
	return z.object({ value: payload }).parse(result).value;
}
