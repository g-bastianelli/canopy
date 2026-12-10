import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { CommandError, GraphSnapshot, HistoryPage } from "../ipc/bindings";
import { makeGraphService } from "./graph-ipc";

const sampleSnapshot: GraphSnapshot = {
	refs: {
		head: {
			kind: "branch",
			name: "main",
			refName: "refs/heads/main",
			commit: "1111111111111111111111111111111111111111",
		},
		localBranches: [
			{
				name: "main",
				refName: "refs/heads/main",
				target: "1111111111111111111111111111111111111111",
				upstream: null,
			},
		],
		remoteBranches: [],
		tags: [],
	},
	worktrees: [],
	history: {
		commits: [
			{
				hash: "1111111111111111111111111111111111111111",
				parents: [],
				authorName: "Ada Lovelace",
				authorEmail: "ada@example.com",
				authorTimestamp: 1_733_600_000,
				subject: "Initial commit",
			},
		],
		offset: 0,
		pageSize: 5000,
		hasMore: false,
		nextOffset: null,
	},
};

const samplePage: HistoryPage = {
	commits: [
		{
			hash: "2222222222222222222222222222222222222222",
			parents: [],
			authorName: "Grace Hopper",
			authorEmail: "grace@example.com",
			authorTimestamp: 1_733_500_000,
			subject: "Older commit",
		},
	],
	offset: 5000,
	pageSize: 5000,
	hasMore: false,
	nextOffset: null,
};

describe("makeGraphService", () => {
	it.effect("invokes graph IPC commands and decodes valid payloads", () =>
		Effect.gen(function* () {
			const calls: Array<{ command: string; args: unknown }> = [];
			const service = makeGraphService({
				invoke: async (command, args) => {
					calls.push({ command, args });
					if (command === "get_graph_snapshot") return sampleSnapshot;
					if (command === "get_graph_history_page") return samplePage;
					throw new Error(`Unexpected command: ${command}`);
				},
			});

			const snapshot = yield* service.getGraphSnapshot("repo-1");
			const page = yield* service.getGraphHistoryPage("repo-1", 5000, 100);

			expect(snapshot).toEqual(sampleSnapshot);
			expect(page).toEqual(samplePage);
			expect(calls).toEqual([
				{
					command: "get_graph_snapshot",
					args: { repositoryId: "repo-1", pageSize: null },
				},
				{
					command: "get_graph_history_page",
					args: { repositoryId: "repo-1", offset: 5000, pageSize: 100 },
				},
			]);
		}),
	);

	it.effect("rejects malformed graph payloads with CommandError", () =>
		Effect.gen(function* () {
			const service = makeGraphService({
				invoke: async () => ({ invalid: true }),
			});

			const error = yield* Effect.flip(service.getGraphSnapshot("repo-1"));
			expect(error).toEqual({
				message: "Unexpected IPC response from `get_graph_snapshot`.",
				output: "Unexpected IPC response from `get_graph_snapshot`.",
				command: null,
				exitCode: null,
				failureClass: { kind: "Other" },
			});
		}),
	);

	it.effect("preserves typed CommandError values including IndexLocked", () =>
		Effect.gen(function* () {
			const lockedError: CommandError = {
				message: "Another git process is running",
				output: "fatal: index.lock",
				command: "git log",
				exitCode: 128,
				failureClass: {
					kind: "IndexLocked",
					lockPath: "/tmp/repo/.git/index.lock",
				},
			};
			const service = makeGraphService({
				invoke: () => Promise.reject(lockedError),
			});

			const error = yield* Effect.flip(
				service.getGraphHistoryPage("repo-1", 5000),
			);
			expect(error).toEqual(lockedError);
		}),
	);
});
