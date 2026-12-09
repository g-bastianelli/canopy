import { ok } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const root = fileURLToPath(new URL("..", import.meta.url));
export const loopback = "127.0.0.1";
export const elementKey = "element-6066-11e4-a52e-4f735466cecf";
export const elements = z.array(z.object({ [elementKey]: z.string() }));
export const session = z.object({ sessionId: z.string() });

export type Driver = { readonly origin: string; readonly sessionPath: string };
const status = z.object({ ready: z.boolean() });

export function rustHostTarget(): string {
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

export async function tauri(
	args: ReadonlyArray<string>,
	env: Readonly<Record<string, string>>,
) {
	const localBin = join(root, "node_modules", ".bin");
	const child = spawn(process.execPath, [join(localBin, "tauri"), ...args], {
		cwd: root,
		env: {
			...process.env,
			...env,
			PATH: `${localBin}:${process.env.PATH ?? ""}`,
		},
		stdio: "inherit",
	});
	await new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) resolve();
			else
				reject(new Error(`tauri ${args[0] ?? ""} failed (${code ?? signal})`));
		});
	});
}

export async function selectPort() {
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

export function startApp(
	binary: string,
	port: number,
	logPath: string,
	lifetime = 60_000,
) {
	const log = openSync(logPath, "w");
	try {
		return spawn(binary, {
			cwd: root,
			env: { ...process.env, TAURI_WEBDRIVER_PORT: String(port) },
			stdio: ["ignore", log, log],
			timeout: lifetime,
			killSignal: "SIGKILL",
		});
	} finally {
		closeSync(log);
	}
}

export async function waitForWebDriver(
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

export async function pollUntil<T>(
	deadline: number,
	check: () => Promise<T | undefined>,
): Promise<T | undefined> {
	const ready = await check();
	if (ready !== undefined || Date.now() >= deadline) return ready;
	await delay(100);
	return pollUntil(deadline, check);
}

export async function webdriver<T>(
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

// The plugin's refresh returns before the old document unloads, so wait for a
// marker set on the old one to disappear.
export async function reload(driver: Driver) {
	const execute = (script: string) =>
		webdriver(
			driver.origin,
			`${driver.sessionPath}/execute/sync`,
			z.unknown(),
			{
				script,
				args: [],
			},
		);
	await execute("window.canopyBeforeReload = true; return null;");
	await webdriver(driver.origin, `${driver.sessionPath}/refresh`, z.null(), {});
	const reloaded = await pollUntil(Date.now() + 10_000, async () => {
		const marker = await execute(
			"return window.canopyBeforeReload ?? null;",
		).catch(() => true);
		return marker === null ? true : undefined;
	});
	ok(reloaded, "The window never reloaded");
}
