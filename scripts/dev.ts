import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { constants } from "node:os";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import config from "../src-tauri/tauri.conf.json" with { type: "json" };

await startDev();

async function startDev(): Promise<void> {
	const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
	const worktree = createHash("sha256").update(root).digest("hex").slice(0, 16);
	const identifier = `${config.identifier}.dev-${worktree}`;
	const port = 20_000 + (Number.parseInt(worktree.slice(0, 8), 16) % 20_000);
	const vite = await createServer({
		root,
		server: { host: "127.0.0.1", port, strictPort: false },
	});

	try {
		// Keep the bound port reserved while Tauri starts.
		await vite.listen();
		const devUrl = vite.resolvedUrls?.local[0];
		if (!devUrl) throw new Error("Vite did not report a loopback URL");

		process.stdout.write(`Canopy dev ${devUrl} (${identifier})\n`);
		const configOverride = JSON.stringify({
			identifier,
			build: { beforeDevCommand: null, devUrl },
		});
		await runTauri(root, configOverride);
	} finally {
		await vite.close();
	}
}

async function runTauri(root: string, configOverride: string): Promise<void> {
	const args = [
		"./node_modules/.bin/tauri",
		"dev",
		"--config",
		configOverride,
		...process.argv.slice(2),
	];
	const tauri = spawn(process.execPath, args, {
		cwd: root,
		// Forward terminal signals to the CLI, Cargo and app as a group.
		detached: true,
		stdio: "inherit",
	});

	let stopping = false;
	function stop(signal: NodeJS.Signals): void {
		process.exitCode ??= 128 + constants.signals[signal];
		if (tauri.pid === undefined) return;
		const forwardedSignal = stopping ? "SIGKILL" : signal;
		stopping = true;
		try {
			process.kill(-tauri.pid, forwardedSignal);
		} catch (error) {
			if (!(
				error instanceof Error &&
				"code" in error &&
				error.code === "ESRCH"
			))
				throw error;
		}
	}

	const signals: NodeJS.Signals[] = ["SIGHUP", "SIGINT", "SIGTERM"];
	for (const signal of signals) process.on(signal, stop);
	try {
		const status = await new Promise<number>((resolve, reject) => {
			tauri.once("error", reject);
			tauri.once("exit", (code, signal) => {
				resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
			});
		});
		process.exitCode ??= status;
	} finally {
		for (const signal of signals) process.off(signal, stop);
	}
}
