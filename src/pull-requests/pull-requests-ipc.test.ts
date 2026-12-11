import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { CommandError, PullRequestLookupResult } from "../ipc/bindings";
import {
	isAllowedPullRequestUrl,
	makePullRequestsService,
} from "./pull-requests-ipc";

describe("PullRequestsIpc", () => {
	it.effect(
		"decodes valid get_pull_requests responses and rejects malformed payloads",
		() =>
			Effect.gen(function* () {
				const readyPayload: PullRequestLookupResult = {
					status: "ready",
					remoteName: "origin",
					owner: "g-bastianelli",
					repo: "canopy",
					byBranch: {
						"feat/pr": {
							number: 42,
							state: "open",
							headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							updatedAt: "2026-12-10T10:00:00Z",
							url: "https://github.com/g-bastianelli/canopy/pull/42",
						},
					},
					badgesByRef: {
						"refs/heads/feat/pr": {
							number: 42,
							state: "open",
							headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							updatedAt: "2026-12-10T10:00:00Z",
							url: "https://github.com/g-bastianelli/canopy/pull/42",
							evaluatedTip: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							canOfferCleanup: false,
						},
					},
				};

				const service = makePullRequestsService({
					invoke: (command, args) => {
						if (
							command === "get_pull_requests" &&
							args?.["repositoryId"] === "repo-1"
						) {
							return Promise.resolve(readyPayload);
						}
						if (
							command === "get_pull_requests" &&
							args?.["repositoryId"] === "repo-bad"
						) {
							return Promise.resolve({ status: "ready", unexpected: true });
						}
						const failure: CommandError = {
							message: "Repository session `repo-closed` is not open.",
							output: "",
							command: null,
							exitCode: null,
							failureClass: { kind: "Other" },
						};
						return Promise.reject(failure);
					},
					openUrl: () => Promise.resolve(),
				});

				const ready = yield* service.getPullRequests("repo-1");
				expect(ready).toEqual(readyPayload);

				const badDecode = yield* service
					.getPullRequests("repo-bad")
					.pipe(Effect.flip);
				expect(badDecode.message).toContain("Unexpected IPC response");

				const closedErr = yield* service
					.getPullRequests("repo-closed")
					.pipe(Effect.flip);
				expect(closedErr.message).toContain("not open");
			}),
	);

	it.effect(
		"enforces https://github.com/ allowlist before invoking opener plugin (AC-048, D15)",
		() =>
			Effect.gen(function* () {
				const opened: Array<string> = [];
				const service = makePullRequestsService({
					invoke: () => Promise.resolve({ status: "noGitHubRemote" }),
					openUrl: (url) => {
						if (url.includes("fail")) {
							return Promise.reject(new Error("opener permission denied"));
						}
						opened.push(url);
						return Promise.resolve();
					},
				});

				expect(
					isAllowedPullRequestUrl(
						"https://github.com/g-bastianelli/canopy/pull/1",
					),
				).toBe(true);
				expect(isAllowedPullRequestUrl("https://evil.example.com/pull/1")).toBe(
					false,
				);
				expect(isAllowedPullRequestUrl("https://github.com/")).toBe(false);

				yield* service.openPullRequestUrl(
					"https://github.com/g-bastianelli/canopy/pull/1",
				);
				expect(opened).toEqual([
					"https://github.com/g-bastianelli/canopy/pull/1",
				]);

				const rejected = yield* service
					.openPullRequestUrl("https://github.enterprise.com/org/repo/pull/1")
					.pipe(Effect.flip);
				expect(rejected.message).toContain("Refused to open non-GitHub");
				expect(opened).toHaveLength(1);

				const openerErr = yield* service
					.openPullRequestUrl(
						"https://github.com/g-bastianelli/canopy/pull/fail",
					)
					.pipe(Effect.flip);
				expect(openerErr.message).toContain("opener permission denied");
			}),
	);
});
