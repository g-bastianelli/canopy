import { createHash, createPublicKey, verify } from "node:crypto";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function verifyMinisignArchive(input: {
	readonly archiveBytes: Buffer;
	readonly signatureBase64: string;
	readonly pubkeyBase64: string;
	readonly expectedVersion: string;
	readonly requireSignedVersion: boolean;
}): void {
	// Node skips whitespace in base64 but the updater's decoder rejects it, so a
	// pubkey with a stray newline would pass here and break every install.
	if (/\s/u.test(input.pubkeyBase64)) {
		throw new Error("Updater pubkey must not contain whitespace");
	}
	const pubLines = Buffer.from(input.pubkeyBase64, "base64")
		.toString("utf8")
		.trimEnd()
		.split("\n");
	const pubEncoded = pubLines[1];
	if (!pubEncoded) {
		throw new Error("Invalid minisign public key: missing key line");
	}
	const pubBytes = Buffer.from(pubEncoded.trim(), "base64");
	if (
		pubBytes.length !== 42 ||
		pubBytes.subarray(0, 2).toString("ascii") !== "Ed"
	) {
		throw new Error(
			"Invalid minisign public key: expected 42-byte Ed25519 key",
		);
	}
	const pubKeyId = pubBytes.subarray(2, 10);
	const rawEd25519Key = pubBytes.subarray(10, 42);
	const publicKey = createPublicKey({
		key: Buffer.concat([ED25519_SPKI_PREFIX, rawEd25519Key]),
		format: "der",
		type: "spki",
	});

	const sigLines = Buffer.from(input.signatureBase64, "base64")
		.toString("utf8")
		.trimEnd()
		.split("\n");
	const sigEncoded = sigLines[1];
	const trustedLine = sigLines[2];
	const globalSigEncoded = sigLines[3];
	if (!sigEncoded || !trustedLine || !globalSigEncoded) {
		throw new Error("Invalid minisign signature: expected 4 lines");
	}

	const sigBin = Buffer.from(sigEncoded.trim(), "base64");
	if (sigBin.length !== 74) {
		throw new Error(
			"Invalid minisign signature: expected 74-byte payload signature",
		);
	}
	const algorithm = sigBin.subarray(0, 2).toString("ascii");
	const sigKeyId = sigBin.subarray(2, 10);
	const payloadSignature = sigBin.subarray(10, 74);

	if (!pubKeyId.equals(sigKeyId)) {
		throw new Error(
			`Updater key ID mismatch: signature key ${sigKeyId.toString("hex")} does not match committed pubkey ${pubKeyId.toString("hex")}`,
		);
	}

	const signedMessage =
		algorithm === "ED"
			? createHash("blake2b512").update(input.archiveBytes).digest()
			: algorithm === "Ed"
				? input.archiveBytes
				: undefined;
	if (!signedMessage) {
		throw new Error(`Unsupported minisign signature algorithm: ${algorithm}`);
	}

	if (!verify(null, signedMessage, publicKey, payloadSignature)) {
		throw new Error("Updater payload signature verification failed");
	}

	const trustedPrefix = "trusted comment: ";
	if (!trustedLine.startsWith(trustedPrefix)) {
		throw new Error("Invalid minisign signature: missing trusted comment");
	}
	const trustedComment = trustedLine.slice(trustedPrefix.length).trimEnd();
	const globalSignature = Buffer.from(globalSigEncoded.trim(), "base64");
	const globalMessage = Buffer.concat([
		payloadSignature,
		Buffer.from(trustedComment, "utf8"),
	]);
	if (!verify(null, globalMessage, publicKey, globalSignature)) {
		throw new Error(
			"Updater trusted-comment global signature verification failed",
		);
	}

	const signedVersion = extractSignedVersion(trustedComment);
	if (signedVersion === undefined) {
		if (input.requireSignedVersion) {
			throw new Error(
				"Updater signature does not carry a signed version required by requireSignedVersion",
			);
		}
		return;
	}

	const normalizedSigned = signedVersion.replace(/^v/u, "");
	const normalizedExpected = input.expectedVersion.replace(/^v/u, "");
	if (normalizedSigned !== normalizedExpected) {
		throw new Error(
			`Updater signed version mismatch: signature carries ${signedVersion}, expected ${input.expectedVersion}`,
		);
	}
}

function extractSignedVersion(trustedComment: string): string | undefined {
	for (const field of trustedComment.split("\t")) {
		if (field.startsWith("version:")) {
			return field.slice("version:".length);
		}
	}
	return undefined;
}
