import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeStashService } from "./stash-ipc";

describe("StashIpc", () => {
	it.effect(
		"invokes create, apply, pop, and drop commands with expected arguments",
		() =>
			Effect.gen(function* () {
				const calls: Array<{
					readonly command: string;
					readonly args: Record<string, unknown> | undefined;
				}> = [];
				const stash = {
					hash: "3333333333333333333333333333333333333333",
					baseCommit: "1111111111111111111111111111111111111111",
					message: "WIP on main: init",
					timestamp: 1_733_600_100,
					selector: "refs/stash@{0}",
				};

				const service = makeStashService({
					invoke: async (command, args) => {
						calls.push({ command, args });
						switch (command) {
							case "create_stash": {
								return { kind: "created", stash };
							}
							case "apply_stash": {
								return { kind: "applied", hash: stash.hash, dropped: false };
							}
							case "pop_stash": {
								return {
									kind: "refusedDirtyWorkingCopy",
									changedFileCount: 2,
									reason: "The working copy must be clean first.",
								};
							}
							case "drop_stash": {
								return {
									kind: "dropped",
									hash: stash.hash,
									message: stash.message,
								};
							}
							case "abort_stash_apply": {
								return null;
							}
							default: {
								throw new Error(`Unexpected command: ${command}`);
							}
						}
					},
				});

				const created = yield* service.createStash("repo-1", "my wip");
				const applied = yield* service.applyStash(
					"repo-1",
					stash.hash,
					stash.selector,
					stash.message,
				);
				const popped = yield* service.popStash(
					"repo-1",
					stash.hash,
					stash.selector,
					stash.message,
				);
				const dropped = yield* service.dropStash(
					"repo-1",
					stash.hash,
					stash.selector,
					stash.message,
				);
				const aborted = yield* service.abortStashApply("repo-1", stash.hash);

				expect(created).toEqual({ kind: "created", stash });
				expect(applied).toEqual({
					kind: "applied",
					hash: stash.hash,
					dropped: false,
				});
				expect(popped).toEqual({
					kind: "refusedDirtyWorkingCopy",
					changedFileCount: 2,
					reason: "The working copy must be clean first.",
				});
				expect(dropped).toEqual({
					kind: "dropped",
					hash: stash.hash,
					message: stash.message,
				});
				expect(aborted).toBeNull();
				expect(calls).toEqual([
					{
						command: "create_stash",
						args: { repositoryId: "repo-1", message: "my wip" },
					},
					{
						command: "apply_stash",
						args: {
							repositoryId: "repo-1",
							stashHash: stash.hash,
							stashSelector: stash.selector,
							stashMessage: stash.message,
						},
					},
					{
						command: "pop_stash",
						args: {
							repositoryId: "repo-1",
							stashHash: stash.hash,
							stashSelector: stash.selector,
							stashMessage: stash.message,
						},
					},
					{
						command: "drop_stash",
						args: {
							repositoryId: "repo-1",
							stashHash: stash.hash,
							stashSelector: stash.selector,
							stashMessage: stash.message,
						},
					},
					{
						command: "abort_stash_apply",
						args: {
							repositoryId: "repo-1",
							stashHash: stash.hash,
						},
					},
				]);
			}),
	);

	it.effect("decodes conflicted apply_stash responses", () =>
		Effect.gen(function* () {
			const service = makeStashService({
				invoke: async () => ({
					kind: "conflicted",
					hash: "3333333333333333333333333333333333333333",
					message: "On main: conflicted",
					conflictCount: 2,
				}),
			});

			const result = yield* service.applyStash(
				"repo-1",
				"3333333333333333333333333333333333333333",
			);
			expect(result).toEqual({
				kind: "conflicted",
				hash: "3333333333333333333333333333333333333333",
				message: "On main: conflicted",
				conflictCount: 2,
			});
		}),
	);

	it.effect("rejects malformed IPC responses as CommandError", () =>
		Effect.gen(function* () {
			const service = makeStashService({
				invoke: async () => ({ kind: "created", stash: { hash: 123 } }),
			});

			const error = yield* Effect.flip(service.createStash("repo-1"));
			expect(error.message).toContain("Unexpected IPC response");
		}),
	);
});
