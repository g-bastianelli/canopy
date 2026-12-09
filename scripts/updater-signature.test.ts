import { describe, expect, it } from "vitest";
import { verifyMinisignArchive } from "./updater-signature";

// Signed with throwaway keys from `tauri signer generate`, never used for releases.
const ARCHIVE = Buffer.from("canopy updater fixture\n");
const PUBKEY =
	"dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEU0OUM3OTU2QTdFM0ZDNkYKUldSdi9PT25Wbm1jNUg0UUNxeWV6SW52K1JiY0crRUNxYkxRNTlSRHczUFMxeGE1ZHNybzNjdk0K";
const OTHER_PUBKEY =
	"dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDczM0FENzIzQjUwNjg0NUMKUldSY2hBYTFJOWM2Yzc3VjVMcXBDQ016S1VkRk0rZCtRYmphQlcxMEwrWjRnaXNaakkwaHFRRUQK";
const SIGNATURE_FOR_0_2_0 =
	"dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSdi9PT25Wbm1jNUxGd2J5Tlh4OERWRmY5UjJTSC9qb2t4enZDb25wenBqTEJUYjBwdlVRRWswN0QvNkV2WkRUNFNJMXF4TVVac0FlQlFsREVxM2xYTXk1em9sTElyZ2dzPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2ODA2Nzk4CWZpbGU6YXJjaGl2ZS50YXIuZ3oJdmVyc2lvbjowLjIuMAp3RnRUYVVyeERFSFpxWjNleWVjbncvZFpxRFFhQUl1SnZEeXk0bnRxK1VoM1JFZnhpSUQ5OERuS3NkaDZ0VkVIY1F1YjFkdnlHaEYybnVpbWZsdHlBUT09Cg==";
const SIGNATURE_WITHOUT_VERSION =
	"dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSdi9PT25Wbm1jNUhLMjl5eWd4QzJpdzdpMWpCYzVJOFZVR2lrSzFEekFyc05hY2V2aXEzdjJJU1gvTnBQd3VPeGlaSUs1M1lQK0trQlc1WDRMNWpTbDgxRkRkcWtXaFFNPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2ODA2Nzk4CWZpbGU6YXJjaGl2ZS50YXIuZ3oKQ0tTL250alJtRXVxV2srWHBJRU9DQ1BndS80TDFzSkorQTBkQk9QMUg1azhXUUVpUDdkSElvVm9BaWk4ZVQyMzgwSHR1UE9rN2dzSzdmSHdmRXc1QlE9PQo=";

const valid = {
	archiveBytes: ARCHIVE,
	signatureBase64: SIGNATURE_FOR_0_2_0,
	pubkeyBase64: PUBKEY,
	expectedVersion: "0.2.0",
	requireSignedVersion: true,
};

describe("verifyMinisignArchive", () => {
	it("accepts an archive signed for the expected version", () => {
		expect(() => verifyMinisignArchive(valid)).not.toThrow();
		expect(() =>
			verifyMinisignArchive({ ...valid, expectedVersion: "v0.2.0" }),
		).not.toThrow();
	});

	it("rejects a different version, key, archive or a whitespace pubkey", () => {
		expect(() =>
			verifyMinisignArchive({ ...valid, expectedVersion: "0.3.0" }),
		).toThrow("signed version mismatch");
		expect(() =>
			verifyMinisignArchive({ ...valid, pubkeyBase64: OTHER_PUBKEY }),
		).toThrow("key ID mismatch");
		expect(() =>
			verifyMinisignArchive({
				...valid,
				archiveBytes: Buffer.from("canopy updater fixturE\n"),
			}),
		).toThrow("payload signature verification failed");
		expect(() =>
			verifyMinisignArchive({ ...valid, pubkeyBase64: `${PUBKEY}\n` }),
		).toThrow("must not contain whitespace");
	});

	it("rejects a trusted comment rewritten to claim another version", () => {
		const retagged = Buffer.from(
			Buffer.from(SIGNATURE_FOR_0_2_0, "base64")
				.toString("utf8")
				.replace("version:0.2.0", "version:0.3.0"),
		).toString("base64");
		expect(() =>
			verifyMinisignArchive({
				...valid,
				signatureBase64: retagged,
				expectedVersion: "0.3.0",
			}),
		).toThrow("global signature verification failed");
	});

	it("requires a signed version only when the app config does", () => {
		const unversioned = {
			...valid,
			signatureBase64: SIGNATURE_WITHOUT_VERSION,
		};
		expect(() => verifyMinisignArchive(unversioned)).toThrow(
			"does not carry a signed version",
		);
		expect(() =>
			verifyMinisignArchive({ ...unversioned, requireSignedVersion: false }),
		).not.toThrow();
	});
});
