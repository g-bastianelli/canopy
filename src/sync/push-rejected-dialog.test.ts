import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import {
	PushRejectedDialog,
	PushRejectedDialogEvents,
} from "./push-rejected-dialog";

describe("PushRejectedDialog (AC-045, AC-084, AC-071)", () => {
	it.effect(
		"offers Pull only when remote is ahead and local has no unique commits (AC-045)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(PushRejectedDialog, {
					repositoryId: "repo-1",
					branch: "main",
					branchIdentity: "6d61696e",
					expectedLocalOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					remote: "origin",
					remoteIdentity: "6f726967696e",
					expectedPushEndpointIdentity: "2f746d702f6f726967696e2e676974",
					upstream: "origin/main",
					upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
					dstRefIdentity: "726566732f68656164732f6d61696e",
					expectedRemoteOid: "1111111111111111111111111111111111111111",
					ahead: 0,
					behind: 2,
					canPull: true,
					canForceWithLease: false,
					setUpstream: false,
					output:
						"!\trefs/heads/main:refs/heads/main\t[rejected] (fetch first)",
					command: "git push -- origin refs/heads/main:refs/heads/main",
					pending: false,
				});

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(
						HtmlLocator.role("heading", {
							name: "Push of main to origin was rejected",
						}),
					)
					.toExist()
					.expect(Locator.className("branch-dialog-copy"))
					.toHaveText(/Canopy fetched origin.*2 commits/u)
					.expect(Locator.className("command-error-meta"))
					.toHaveText(/Run in terminal: git push -- origin/u)
					.expect(Locator.className("command-error-output"))
					.toHaveText(/\[rejected\] \(fetch first\)/u)
					.expect(HtmlLocator.role("button", { name: "Force push with lease" }))
					.toBeAbsent()
					.click(HtmlLocator.role("button", { name: "Pull" }))
					.emitted(
						PushRejectedDialogEvents.RequestedPull({
							branchIdentity: "6d61696e",
							upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
							remoteIdentity: "6f726967696e",
							dstRefIdentity: "726566732f68656164732f6d61696e",
							setUpstream: false,
						}),
					);
			}),
	);

	it.effect(
		"requires explicit confirmation naming branch and remote before emitting ConfirmedForceWithLease (AC-084, AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(PushRejectedDialog, {
					repositoryId: "repo-1",
					branch: "feat/amend",
					branchIdentity: "666561742f616d656e64",
					expectedLocalOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					remote: "origin",
					remoteIdentity: "6f726967696e",
					expectedPushEndpointIdentity: "2f746d702f6f726967696e2e676974",
					upstream: "origin/feat/amend",
					upstreamIdentity:
						"6f726967696e:726566732f68656164732f666561742f616d656e64",
					dstRefIdentity: "726566732f68656164732f666561742f616d656e64",
					expectedRemoteOid: "2222222222222222222222222222222222222222",
					ahead: 1,
					behind: 1,
					canPull: true,
					canForceWithLease: true,
					setUpstream: false,
					output:
						"!\trefs/heads/feat/amend:refs/heads/feat/amend\t[rejected] (non-fast-forward)",
					command:
						"git push -- origin refs/heads/feat/amend:refs/heads/feat/amend",
					pending: false,
				});

				const forceBtn = HtmlLocator.role("button", {
					name: "Force push with lease",
				});
				const pullBtn = HtmlLocator.role("button", { name: "Pull" });

				// Step 1: clicking Force push with lease opens confirmation step (never runs directly).
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(pullBtn)
					.toExist()
					.click(forceBtn)
					.expectNone()
					.expect(
						HtmlLocator.role("heading", {
							name: "Force push feat/amend to origin with lease?",
						}),
					)
					.toExist()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/feat\/amend/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/origin/u)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/--force-with-lease/u)
					// Operation gate disables confirmation button while another operation runs.
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "commit" },
					})
					.expect(forceBtn)
					.toBeDisabled(true)
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(forceBtn)
					.toBeDisabled(false)
					.click(forceBtn)
					.emitted(
						PushRejectedDialogEvents.ConfirmedForceWithLease({
							branchIdentity: "666561742f616d656e64",
							expectedLocalOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
							remoteIdentity: "6f726967696e",
							expectedPushEndpointIdentity: "2f746d702f6f726967696e2e676974",
							dstRefIdentity: "726566732f68656164732f666561742f616d656e64",
							expectedRemoteOid: "2222222222222222222222222222222222222222",
							setUpstream: false,
						}),
					)
					.click(HtmlLocator.role("button", { name: "Cancel" }))
					.emitted(PushRejectedDialogEvents.Closed());
			}),
	);
});
