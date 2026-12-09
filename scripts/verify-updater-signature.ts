import { readFile } from "node:fs/promises";
import process from "node:process";
import config from "../src-tauri/tauri.conf.json" with { type: "json" };
import { verifyMinisignArchive } from "./updater-signature";

await main();

async function main(): Promise<void> {
	const archivePath = process.argv[2];
	const signaturePath = process.argv[3];
	const expectedVersion = process.argv[4];

	if (!archivePath || !signaturePath || !expectedVersion) {
		throw new Error(
			"Usage: bun scripts/verify-updater-signature.ts <archive-path> <sig-path> <expected-version>",
		);
	}

	const { pubkey, requireSignedVersion } = config.plugins.updater;

	const archiveBytes = await readFile(archivePath);
	const signatureBase64 = (await readFile(signaturePath, "utf8")).trim();

	verifyMinisignArchive({
		archiveBytes,
		signatureBase64,
		pubkeyBase64: pubkey,
		expectedVersion,
		requireSignedVersion,
	});

	process.stdout.write(
		`Verified updater signature for ${archivePath} (version ${expectedVersion}).\n`,
	);
}
