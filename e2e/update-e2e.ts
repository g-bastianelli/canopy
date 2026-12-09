import { ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	stat,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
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

const target = join(root, "src-tauri", "target", "update-e2e");
const installedVersion = "1.0.0";
const releasedVersion = "1.0.1";
const archiveName = "Canopy.app.tar.gz";

type SigningKey = { readonly path: string; readonly pubkey: string };
type Driver = { readonly origin: string; readonly sessionPath: string };

await updateE2e();

async function updateE2e() {
	strictEqual(
		process.platform,
		"darwin",
		"The update end-to-end test requires macOS",
	);
	const buildTarget = rustHostTarget();
	// Tauri rejects an executable path through a symlink, and /var is one on macOS.
	const work = await mkdtemp(
		join(await realpath(tmpdir()), "canopy-update-e2e-"),
	);
	const bundleDir = join(target, buildTarget, "debug", "bundle", "macos");
	const serverPort = await selectPort();
	const trustedKey = await generateKey(join(work, "keys", "trusted.key"));
	const otherKey = await generateKey(join(work, "keys", "other.key"));

	// Built first: its archive is the release the installed version downloads.
	await buildBundle(buildTarget, releasedVersion, serverPort, trustedKey);
	const archive = join(work, "release", archiveName);
	await mkdir(join(work, "release"));
	await copyFile(join(bundleDir, archiveName), archive);
	const trustedSignature = await readFile(
		join(bundleDir, `${archiveName}.sig`),
		"utf8",
	);
	const otherSignature = await signWith(otherKey, archive, work);

	await buildBundle(buildTarget, installedVersion, serverPort, trustedKey);
	const installedApp = join(work, "Applications", "Canopy.app");
	await mkdir(join(work, "Applications"));
	run("ditto", [join(bundleDir, "Canopy.app"), installedApp]);
	const executable = plistValue(installedApp, "CFBundleExecutable");
	ok(executable, "The built bundle has no CFBundleExecutable");
	const binary = join(installedApp, "Contents", "MacOS", executable);

	const release = await serveRelease(serverPort, archive, buildTarget);
	try {
		release.signature = otherSignature;
		await refuseForeignSignature(binary, installedApp, work);
		release.signature = trustedSignature;
		await installAndRestart(binary, installedApp, work);
	} catch (error) {
		throw new Error(`Update end-to-end test failed. Logs: ${work}`, {
			cause: error,
		});
	} finally {
		// A cleanup failure must not hide the test failure that carries the logs path.
		await stopInstalledApp(binary).catch((error: unknown) => {
			process.stderr.write(`${String(error)}\n`);
		});
		release.server.close();
	}
	await rm(work, { recursive: true, force: true });
	process.stdout.write(
		`Canopy ${installedVersion} refused a foreign signature, then installed ${releasedVersion} and restarted on it.\n`,
	);
}

async function refuseForeignSignature(
	binary: string,
	installedApp: string,
	work: string,
) {
	const { driver } = await openWindow(binary, join(work, "refused.log"));
	await click(driver, await findButton(driver, "Install and restart"));
	const expected = `Could not install Canopy v${releasedVersion}: Update signature verification failed`;
	const shownError = (timeout: number) =>
		pollUntil(Date.now() + timeout, async () => {
			const texts = await textsOf(driver, ".update-banner-error");
			return texts.find((text) => text.startsWith(expected));
		});
	ok(await shownError(60_000), `The banner never reported "${expected}"`);
	// Rust owns the update status, so a reloaded window shows the same failure.
	await webdriver(driver.origin, `${driver.sessionPath}/refresh`, z.null(), {});
	ok(await shownError(10_000), "A reloaded window lost the install failure");
	strictEqual(
		plistValue(installedApp, "CFBundleShortVersionString"),
		installedVersion,
	);
	await stopInstalledApp(binary);
}

async function installAndRestart(
	binary: string,
	installedApp: string,
	work: string,
) {
	const { app, driver } = await openWindow(binary, join(work, "installed.log"));
	await click(driver, await findButton(driver, "Install and restart"));
	const restartedPid = await pollUntil(Date.now() + 120_000, async () => {
		if (
			plistValue(installedApp, "CFBundleShortVersionString") !== releasedVersion
		)
			return undefined;
		return runningPids(binary).find((pid) => pid !== app.pid);
	});
	ok(restartedPid, `Canopy did not restart on ${releasedVersion}`);
	// The restarted process inherits the WebDriver port, so a new session proves its window is up.
	const restarted = await pollUntil(Date.now() + 15_000, async () =>
		webdriver(driver.origin, "/session", session, {
			capabilities: { alwaysMatch: {} },
		}).catch(() => undefined),
	);
	ok(
		restarted,
		`Canopy ${releasedVersion} did not open its window after restarting`,
	);
}

async function generateKey(path: string): Promise<SigningKey> {
	await tauri(["signer", "generate", "--ci", "--write-keys", path], {});
	return { path, pubkey: (await readFile(`${path}.pub`, "utf8")).trim() };
}

async function signWith(key: SigningKey, archive: string, work: string) {
	const copy = join(work, "foreign", archiveName);
	await mkdir(join(work, "foreign"));
	await copyFile(archive, copy);
	await tauri(
		[
			"signer",
			"sign",
			"--private-key-path",
			key.path,
			"--password",
			"",
			"--app-version",
			releasedVersion,
			copy,
		],
		{},
	);
	return readFile(`${copy}.sig`, "utf8");
}

async function buildBundle(
	buildTarget: string,
	version: string,
	serverPort: number,
	key: SigningKey,
) {
	const config = {
		version,
		identifier: `${tauriConfig.identifier}.update-e2e`,
		build: {
			beforeBuildCommand:
				"vite build --outDir src-tauri/target/update-e2e/dist",
			frontendDist: "target/update-e2e/dist",
		},
		bundle: { createUpdaterArtifacts: true },
		app: {
			windows: tauriConfig.app.windows.map((window) =>
				Object.assign({}, window, { focus: false }),
			),
		},
		plugins: {
			updater: {
				pubkey: key.pubkey,
				endpoints: [`http://${loopback}:${serverPort}/latest.json`],
				dangerousInsecureTransportProtocol: true,
			},
		},
	};
	await tauri(
		[
			"build",
			"--debug",
			"--bundles",
			"app",
			"--target",
			buildTarget,
			"--features",
			"macos-smoke,update-e2e",
			"--config",
			JSON.stringify(config),
			"--",
			"--locked",
		],
		{
			CARGO_TARGET_DIR: target,
			TAURI_SIGNING_PRIVATE_KEY: await readFile(key.path, "utf8"),
			TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "",
		},
	);
}

async function serveRelease(
	port: number,
	archive: string,
	buildTarget: string,
) {
	const size = (await stat(archive)).size;
	const platform = buildTarget.startsWith("aarch64")
		? "darwin-aarch64"
		: "darwin-x86_64";
	const release = {
		signature: "",
		server: createServer((request, response) => {
			if (request.url === "/latest.json") {
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(
					JSON.stringify({
						version: releasedVersion,
						notes: "Update end-to-end test release.",
						pub_date: new Date().toISOString(),
						platforms: {
							[platform]: {
								signature: release.signature,
								url: `http://${loopback}:${port}/${archiveName}`,
							},
						},
					}),
				);
				return;
			}
			if (request.url === `/${archiveName}`) {
				response.writeHead(200, {
					"Content-Type": "application/gzip",
					"Content-Length": size,
				});
				createReadStream(archive).pipe(response);
				return;
			}
			response.writeHead(404).end();
		}),
	};
	release.server.listen(port, loopback);
	await once(release.server, "listening");
	return release;
}

async function openWindow(binary: string, logPath: string) {
	const port = await selectPort();
	const origin = `http://${loopback}:${port}`;
	const app = startApp(binary, port, logPath);
	await once(app, "spawn");
	if ((await waitForWebDriver(origin, port, app)) === "port-in-use") {
		throw new Error(`WebDriver port ${port} belongs to another process`);
	}
	const { sessionId } = await webdriver(origin, "/session", session, {
		capabilities: { alwaysMatch: {} },
	});
	const driver: Driver = {
		origin,
		sessionPath: `/session/${encodeURIComponent(sessionId)}`,
	};
	return { app, driver };
}

async function findButton(driver: Driver, label: string) {
	const button = await pollUntil(Date.now() + 30_000, async () => {
		const buttons = await webdriver(
			driver.origin,
			`${driver.sessionPath}/elements`,
			elements,
			{ using: "css selector", value: "button" },
		);
		const ids = buttons.map((element) => element[elementKey]);
		const labels = await Promise.all(ids.map((id) => elementText(driver, id)));
		return ids[labels.indexOf(label)];
	});
	ok(button, `No "${label}" button appeared`);
	return button;
}

async function click(driver: Driver, elementId: string) {
	await webdriver(
		driver.origin,
		`${driver.sessionPath}/element/${encodeURIComponent(elementId)}/click`,
		z.null(),
		{},
	);
}

async function textsOf(driver: Driver, selector: string) {
	const found = await webdriver(
		driver.origin,
		`${driver.sessionPath}/elements`,
		elements,
		{ using: "css selector", value: selector },
	);
	return Promise.all(
		found.map((element) => elementText(driver, element[elementKey])),
	);
}

function elementText(driver: Driver, elementId: string) {
	return webdriver(
		driver.origin,
		`${driver.sessionPath}/element/${encodeURIComponent(elementId)}/text`,
		z.string(),
	);
}

function plistValue(app: string, key: string) {
	// The plugin swaps the bundle in place, so Info.plist can briefly be missing.
	const plist = spawnSync(
		"plutil",
		["-extract", key, "raw", "-o", "-", join(app, "Contents", "Info.plist")],
		{ encoding: "utf8" },
	);
	return plist.status === 0 ? plist.stdout.trim() : undefined;
}

function runningPids(binary: string) {
	const pgrep = spawnSync("pgrep", ["-f", binary], { encoding: "utf8" });
	return pgrep.stdout
		.split("\n")
		.filter((line) => line !== "")
		.map(Number);
}

async function stopInstalledApp(binary: string) {
	for (const pid of runningPids(binary)) process.kill(pid, "SIGTERM");
	const stopped = await pollUntil(Date.now() + 10_000, async () =>
		runningPids(binary).length === 0 ? true : undefined,
	);
	ok(stopped, "Canopy did not quit after SIGTERM");
}

function run(command: string, args: ReadonlyArray<string>) {
	const result = spawnSync(command, args, { encoding: "utf8" });
	if (result.status !== 0) {
		throw (
			result.error ??
			new Error(`${command} ${args.join(" ")} failed: ${result.stderr}`)
		);
	}
	return result.stdout;
}
