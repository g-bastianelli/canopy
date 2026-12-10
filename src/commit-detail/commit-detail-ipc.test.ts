import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { CommandError, CommitDetail, FileDiff } from "../ipc/bindings";
import { makeCommitDetailService } from "./commit-detail-ipc";

function toBytes(value: string): Array<number> {
	return Array.from(new TextEncoder().encode(value));
}

const sampleDetail: CommitDetail = {
	hash: "1111111111111111111111111111111111111111",
	parents: ["0000000000000000000000000000000000000000"],
	authorName: "Ada Lovelace",
	authorEmail: "ada@example.com",
	authorTimestamp: 1_733_600_000,
	message: "feat: initial detail\n\nWith body",
	files: [
		{
			path: "src/app.ts",
			oldPath: null,
			pathBytes: toBytes("src/app.ts"),
			oldPathBytes: null,
			status: "modified",
			isBinary: false,
			additions: 4,
			deletions: 1,
		},
	],
};

const sampleDiff: FileDiff = {
	path: "src/app.ts",
	oldPath: null,
	status: "modified",
	isBinary: false,
	additions: 1,
	deletions: 0,
	oldMode: "100644",
	newMode: "100644",
	isTruncated: false,
	hunks: [
		{
			header: "@@ -1,1 +1,2 @@",
			oldStart: 1,
			oldCount: 1,
			newStart: 1,
			newCount: 2,
			lines: [
				{ kind: "context", oldLine: 1, newLine: 1, text: "line 1" },
				{ kind: "addition", oldLine: null, newLine: 2, text: "line 2" },
			],
		},
	],
};

describe("CommitDetailIpc", () => {
	it.effect(
		"decodes CommitDetail and FileDiff payloads at the IPC boundary",
		() =>
			Effect.gen(function* () {
				const calls: Array<{
					readonly command: string;
					readonly args: Record<string, unknown> | undefined;
				}> = [];
				const copied: Array<string> = [];
				const service = makeCommitDetailService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						return command === "get_commit_detail" ? sampleDetail : sampleDiff;
					},
					writeClipboard: async (text) => {
						copied.push(text);
					},
				});

				const detail = yield* service.getCommitDetail(
					"repo-1",
					sampleDetail.hash,
				);
				const diff = yield* service.getCommitFileDiff(
					"repo-1",
					sampleDetail.hash,
					toBytes("src/app.ts"),
					null,
				);
				yield* service.copyText(sampleDetail.hash);

				expect(detail).toEqual(sampleDetail);
				expect(diff).toEqual(sampleDiff);
				expect(copied).toEqual([sampleDetail.hash]);
				expect(calls).toEqual([
					{
						command: "get_commit_detail",
						args: { repositoryId: "repo-1", commitHash: sampleDetail.hash },
					},
					{
						command: "get_commit_file_diff",
						args: {
							repositoryId: "repo-1",
							commitHash: sampleDetail.hash,
							pathBytes: toBytes("src/app.ts"),
							oldPathBytes: null,
						},
					},
				]);
			}),
	);

	it.effect(
		"rejects malformed IPC payloads and normalizes transport and clipboard errors",
		() =>
			Effect.gen(function* () {
				const backendError: CommandError = {
					message: "fatal: bad object",
					output: "fatal: bad object",
					command: "git show bad",
					exitCode: 128,
					failureClass: { kind: "Other" },
				};
				const service = makeCommitDetailService({
					invoke: (command) => {
						if (command === "get_commit_detail") {
							return Promise.resolve({ invalid: true });
						}
						return Promise.reject(backendError);
					},
					writeClipboard: async () => {
						throw new Error("Clipboard permission denied");
					},
				});

				const decodeErr = yield* Effect.flip(
					service.getCommitDetail("repo-1", sampleDetail.hash),
				);
				expect(decodeErr.message).toContain("Unexpected IPC response");

				const gitErr = yield* Effect.flip(
					service.getCommitFileDiff(
						"repo-1",
						sampleDetail.hash,
						toBytes("a.txt"),
						null,
					),
				);
				expect(gitErr).toEqual(backendError);

				const clipErr = yield* Effect.flip(service.copyText("abc"));
				expect(clipErr.message).toBe("Clipboard permission denied");
			}),
	);
});
