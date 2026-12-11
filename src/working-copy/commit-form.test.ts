import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { OperationStateKey } from "../components";
import type { CommandError } from "../ipc/bindings";
import { CommitFormEvents, CommitFormMessage } from "./commit-form-model";
import {
	CommitFormNoDeps,
	CreateCommit,
	LoadAmendContext,
} from "./commit-form";

const HEAD_HASH = "1111111111111111111111111111111111111111";

describe("CommitForm Scene", () => {
	it.effect(
		"keeps commit disabled while summary or staged changes are missing and names what is missing (AC-024)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CommitFormNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: HEAD_HASH,
					stagedCount: 0,
					operation: "none",
				});

				const summaryInput = HtmlLocator.label("Commit summary");
				const submitButton = HtmlLocator.role("button", { name: /^Commit/u });
				const reason = Locator.attr("data-reason", "commit-disabled");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(submitButton)
					.toBeDisabled()
					.expect(reason)
					.toHaveText("Enter a commit summary and stage at least one change.")
					// Typing summary while 0 staged still keeps commit disabled and says staged change is missing.
					.type(summaryInput, "feat: wip")
					.expect(submitButton)
					.toBeDisabled()
					.expect(reason)
					.toHaveText("Stage at least one change to commit.")
					// Clearing summary while >=1 staged says summary is missing.
					.type(summaryInput, "   ")
					.props({
						repositoryId: "repo-1",
						headCommitHash: HEAD_HASH,
						stagedCount: 2,
						operation: "none",
					})
					.expect(submitButton)
					.toBeDisabled()
					.expect(reason)
					.toHaveText("Enter a commit summary.")
					// Non-empty summary + staged change enables commit.
					.type(summaryInput, "feat: ready")
					.expect(submitButton)
					.toBeDisabled(false)
					.expect(reason)
					.toBeAbsent();
			}),
	);

	it.effect(
		"creates a commit on button click and Cmd+Enter and clears the form afterward (AC-023)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CommitFormNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: HEAD_HASH,
					stagedCount: 1,
					operation: "none",
				});

				const summaryInput = HtmlLocator.label("Commit summary");
				const descriptionInput = HtmlLocator.label("Commit description");
				const submitButton = HtmlLocator.role("button", { name: /^Commit/u });

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.type(summaryInput, "feat: first commit")
					.type(descriptionInput, "detailed explanation")
					.click(submitButton)
					.expectExact(
						CreateCommit.make({
							repositoryId: "repo-1",
							summary: "feat: first commit",
							description: "detailed explanation",
							amend: false,
							expectedHeadHash: null,
						}),
					)
					.resolve(
						CreateCommit,
						CommitFormMessage.SucceededCommit({
							result: {
								hash: "2222222222222222222222222222222222222222",
								amended: false,
							},
						}),
					)
					.emitted(
						CommitFormEvents.Committed({
							hash: "2222222222222222222222222222222222222222",
							amended: false,
						}),
					)
					.expect(summaryInput)
					.toHaveValue("")
					.expect(descriptionInput)
					.toHaveValue("")
					// Now commit via Cmd+Enter inside the description textarea.
					.type(summaryInput, "feat: shortcut commit")
					.type(descriptionInput, "via cmd+enter")
					.keydown(descriptionInput, "Enter", { meta: true })
					.expectDefaultPrevented()
					.expectExact(
						CreateCommit.make({
							repositoryId: "repo-1",
							summary: "feat: shortcut commit",
							description: "via cmd+enter",
							amend: false,
							expectedHeadHash: null,
						}),
					)
					.resolve(
						CreateCommit,
						CommitFormMessage.SucceededCommit({
							result: {
								hash: "3333333333333333333333333333333333333333",
								amended: false,
							},
						}),
					)
					.emitted(
						CommitFormEvents.Committed({
							hash: "3333333333333333333333333333333333333333",
							amended: false,
						}),
					);
			}),
	);

	it.effect(
		"preserves message and amend state and shows hook/signing output without retrying on failure (AC-025, AC-093)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CommitFormNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: HEAD_HASH,
					stagedCount: 1,
					operation: "none",
				});

				const summaryInput = HtmlLocator.label("Commit summary");
				const descriptionInput = HtmlLocator.label("Commit description");
				const submitButton = HtmlLocator.role("button", { name: /^Commit/u });
				const hookError: CommandError = {
					message: "Git could not create the commit (exit code 1).",
					output: "pre-commit: lint check failed\nfix src/app.ts",
					command: "git commit -m 'feat: fails hook'",
					exitCode: 1,
					failureClass: { kind: "Other" },
				};

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.type(summaryInput, "feat: fails hook")
					.type(descriptionInput, "keep this body")
					.click(submitButton)
					.expectExact(
						CreateCommit.make({
							repositoryId: "repo-1",
							summary: "feat: fails hook",
							description: "keep this body",
							amend: false,
							expectedHeadHash: null,
						}),
					)
					.resolve(
						CreateCommit,
						CommitFormMessage.FailedCommit({ error: hookError, amend: false }),
					)
					.expectNone()
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/pre-commit: lint check failed/u)
					.expect(summaryInput)
					.toHaveValue("feat: fails hook")
					.expect(descriptionInput)
					.toHaveValue("keep this body");
			}),
	);

	it.effect(
		"fills last commit message on Amend on, restores draft on Amend off, warns when on upstream, and amends with 0 staged (AC-097, AC-098, AC-100)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CommitFormNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: HEAD_HASH,
					stagedCount: 0,
					operation: "none",
				});

				const amendToggle = HtmlLocator.label("Amend last commit");
				const summaryInput = HtmlLocator.label("Commit summary");
				const descriptionInput = HtmlLocator.label("Commit description");
				const upstreamWarning = Locator.attr("data-warning", "amend-upstream");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.type(summaryInput, "draft summary")
					.type(descriptionInput, "draft body")
					// Turn Amend on -> loads HEAD message and warns about upstream.
					.click(amendToggle)
					.expect(amendToggle)
					.toBeChecked()
					.expectExact(
						LoadAmendContext.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadAmendContext,
						CommitFormMessage.SucceededLoadAmendContext({
							context: {
								kind: "available",
								headHash: HEAD_HASH,
								summary: "prev commit summary",
								description: "prev commit body",
								onUpstream: true,
								upstreamName: "origin/main",
							},
							generation: 1,
						}),
					)
					.expect(summaryInput)
					.toHaveValue("prev commit summary")
					.expect(descriptionInput)
					.toHaveValue("prev commit body")
					.expect(upstreamWarning)
					.toHaveText(/origin\/main.*force push/u)
					// Edit while Amend is on, then turn Amend off -> restores previous draft and hides warning.
					.type(summaryInput, "edited while amending")
					.click(amendToggle)
					.expect(amendToggle)
					.toBeChecked(false)
					.expect(summaryInput)
					.toHaveValue("draft summary")
					.expect(descriptionInput)
					.toHaveValue("draft body")
					.expect(upstreamWarning)
					.toBeAbsent()
					// Turn Amend back on without upstream -> submit succeeds with 0 staged changes and clears form + Amend off.
					.click(amendToggle)
					.expectExact(
						LoadAmendContext.make({ repositoryId: "repo-1", generation: 3 }),
					)
					.resolve(
						LoadAmendContext,
						CommitFormMessage.SucceededLoadAmendContext({
							context: {
								kind: "available",
								headHash: HEAD_HASH,
								summary: "prev commit summary",
								description: "prev commit body",
								onUpstream: false,
								upstreamName: null,
							},
							generation: 3,
						}),
					)
					.expect(upstreamWarning)
					.toBeAbsent()
					.type(summaryInput, "reworded summary")
					.click(HtmlLocator.role("button", { name: /^Amend commit/u }))
					.expectExact(
						CreateCommit.make({
							repositoryId: "repo-1",
							summary: "reworded summary",
							description: "prev commit body",
							amend: true,
							expectedHeadHash: HEAD_HASH,
						}),
					)
					.resolve(
						CreateCommit,
						CommitFormMessage.SucceededCommit({
							result: {
								hash: "4444444444444444444444444444444444444444",
								amended: true,
							},
						}),
					)
					.emitted(
						CommitFormEvents.Committed({
							hash: "4444444444444444444444444444444444444444",
							amended: true,
						}),
					)
					.expect(amendToggle)
					.toBeChecked(false)
					.expect(summaryInput)
					.toHaveValue("")
					.expect(descriptionInput)
					.toHaveValue("");
			}),
	);

	it.effect(
		"disables Amend with explicit reason when repo has no commit or merge/rebase/cherry-pick is in progress (AC-099)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CommitFormNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: null,
					stagedCount: 1,
					operation: "none",
				});

				const amendToggle = HtmlLocator.label("Amend last commit");
				const amendReason = Locator.attr("data-reason", "amend-disabled");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.expect(amendToggle)
					.toBeDisabled()
					.expect(amendReason)
					.toHaveText(/no commits yet/u)
					.props({
						repositoryId: "repo-1",
						headCommitHash: HEAD_HASH,
						stagedCount: 1,
						operation: "merge",
					})
					.expect(amendToggle)
					.toBeDisabled()
					.expect(amendReason)
					.toHaveText(/merge is in progress/u)
					.props({
						repositoryId: "repo-1",
						headCommitHash: HEAD_HASH,
						stagedCount: 1,
						operation: "rebase",
					})
					.expect(amendToggle)
					.toBeDisabled()
					.expect(amendReason)
					.toHaveText(/rebase is in progress/u)
					.props({
						repositoryId: "repo-1",
						headCommitHash: HEAD_HASH,
						stagedCount: 1,
						operation: "cherryPick",
					})
					.expect(amendToggle)
					.toBeDisabled()
					.expect(amendReason)
					.toHaveText(/cherry-pick is in progress/u);
			}),
	);

	it.effect(
		"disables commit and amend controls while another operation runs in the tab (AC-071)",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CommitFormNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: HEAD_HASH,
					stagedCount: 1,
					operation: "none",
				});

				const summaryInput = HtmlLocator.label("Commit summary");
				const descriptionInput = HtmlLocator.label("Commit description");
				const amendToggle = HtmlLocator.label("Amend last commit");
				const submitButton = HtmlLocator.role("button", { name: /^Commit/u });

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.type(summaryInput, "feat: ready")
					.shared(OperationStateKey, {
						runningByRepository: { "repo-1": "fetch" },
					})
					.expect(summaryInput)
					.toBeDisabled()
					.expect(descriptionInput)
					.toBeDisabled()
					.expect(amendToggle)
					.toBeDisabled()
					.expect(submitButton)
					.toBeDisabled()
					.expect(Locator.attr("data-reason", "commit-disabled"))
					.toHaveText("Waiting for fetch to finish\u2026");

				// Running operation in a different tab must not disable this tab's controls.
				scene
					.shared(OperationStateKey, {
						runningByRepository: { "repo-2": "commit" },
					})
					.expect(summaryInput)
					.toBeDisabled(false)
					.expect(amendToggle)
					.toBeDisabled(false)
					.expect(submitButton)
					.toBeDisabled(false);
			}),
	);

	it.effect(
		"supports Cmd+Enter from summary input, ignores shortcut when invalid/busy, and keeps amend error/state on failure",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CommitFormNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: HEAD_HASH,
					stagedCount: 0,
					operation: "none",
				});

				const summaryInput = HtmlLocator.label("Commit summary");
				const amendToggle = HtmlLocator.label("Amend last commit");
				const upstreamWarning = Locator.attr("data-warning", "amend-upstream");

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					// Cmd+Enter with empty summary & 0 staged does not dispatch CreateCommit.
					.keydown(summaryInput, "Enter", { meta: true })
					.expectNone()
					// Turn Amend on -> load HEAD -> keep Amend + message + upstream warning on FailedCommit.
					.click(amendToggle)
					.expectExact(
						LoadAmendContext.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadAmendContext,
						CommitFormMessage.SucceededLoadAmendContext({
							context: {
								kind: "available",
								headHash: HEAD_HASH,
								summary: "pushed commit",
								description: "body",
								onUpstream: true,
								upstreamName: "origin/main",
							},
							generation: 1,
						}),
					)
					.keydown(summaryInput, "Enter", { meta: true })
					.expectDefaultPrevented()
					.expectExact(
						CreateCommit.make({
							repositoryId: "repo-1",
							summary: "pushed commit",
							description: "body",
							amend: true,
							expectedHeadHash: HEAD_HASH,
						}),
					)
					.resolve(
						CreateCommit,
						CommitFormMessage.FailedCommit({
							error: {
								message: "Git could not amend the commit (exit code 1).",
								output: "gpg: signing failed",
								command: "git commit --amend -m 'pushed commit' -m body",
								exitCode: 1,
								failureClass: { kind: "Other" },
							},
							amend: true,
						}),
					)
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/gpg: signing failed/u)
					// Editing while error is visible keeps the hook/signing output readable until dismissed or retried.
					.type(summaryInput, "edited after failure")
					.expect(HtmlLocator.role("alert"))
					.toExist()
					.expect(amendToggle)
					.toBeChecked()
					.expect(upstreamWarning)
					.toExist()
					.click(HtmlLocator.role("button", { name: "Dismiss" }))
					.expect(HtmlLocator.role("alert"))
					.toBeAbsent();
			}),
	);

	it.effect(
		"ignores stale amend context responses, handles unavailable amend context, and surfaces load errors",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CommitFormNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: HEAD_HASH,
					stagedCount: 1,
					operation: "none",
				});

				const summaryInput = HtmlLocator.label("Commit summary");
				const amendToggle = HtmlLocator.label("Amend last commit");

				// 1. Toggle Amend on, then off mid-load; stale response must be ignored.
				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.type(summaryInput, "keep my draft")
					.click(amendToggle)
					.expectExact(
						LoadAmendContext.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.keepPending(LoadAmendContext)
					.click(amendToggle)
					.expect(amendToggle)
					.toBeChecked(false)
					.expect(summaryInput)
					.toHaveValue("keep my draft")
					.resolve(
						LoadAmendContext,
						CommitFormMessage.SucceededLoadAmendContext({
							context: {
								kind: "available",
								headHash: HEAD_HASH,
								summary: "stale commit",
								description: "",
								onUpstream: false,
								upstreamName: null,
							},
							generation: 1,
						}),
					)
					.expect(summaryInput)
					.toHaveValue("keep my draft")
					// 2. Backend unavailable turns Amend off, restores draft, and emits RequestedReload.
					.click(amendToggle)
					.expectExact(
						LoadAmendContext.make({ repositoryId: "repo-1", generation: 3 }),
					)
					.resolve(
						LoadAmendContext,
						CommitFormMessage.SucceededLoadAmendContext({
							context: {
								kind: "unavailable",
								reason: "mergeInProgress",
							},
							generation: 3,
						}),
					)
					.emitted(CommitFormEvents.RequestedReload())
					.expect(amendToggle)
					.toBeChecked(false)
					.expect(summaryInput)
					.toHaveValue("keep my draft")
					// 3. Load failure turns Amend off, restores draft, and shows error notice.
					.click(amendToggle)
					.expectExact(
						LoadAmendContext.make({ repositoryId: "repo-1", generation: 5 }),
					)
					.resolve(
						LoadAmendContext,
						CommitFormMessage.FailedLoadAmendContext({
							error: {
								message: "git show failed",
								output: "fatal: bad object HEAD",
								command: "git show HEAD",
								exitCode: 128,
								failureClass: { kind: "Other" },
							},
							generation: 5,
						}),
					)
					.expect(amendToggle)
					.toBeChecked(false)
					.expect(summaryInput)
					.toHaveValue("keep my draft")
					.expect(HtmlLocator.role("alert"))
					.toHaveText(/fatal: bad object HEAD/u);
			}),
	);

	it.effect(
		"allows turning Amend off to recover the draft if an external operation starts while Amend is active",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CommitFormNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: HEAD_HASH,
					stagedCount: 1,
					operation: "none",
				});

				const summaryInput = HtmlLocator.label("Commit summary");
				const amendToggle = HtmlLocator.label("Amend last commit");
				const submitButton = HtmlLocator.role("button", { name: /^Amend/u });

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.type(summaryInput, "my draft")
					.click(amendToggle)
					.expectExact(
						LoadAmendContext.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadAmendContext,
						CommitFormMessage.SucceededLoadAmendContext({
							context: {
								kind: "available",
								headHash: HEAD_HASH,
								summary: "head msg",
								description: "",
								onUpstream: false,
								upstreamName: null,
							},
							generation: 1,
						}),
					)
					// External merge begins while Amend is checked: submit is disabled, but Amend can still be turned off.
					.props({
						repositoryId: "repo-1",
						headCommitHash: HEAD_HASH,
						stagedCount: 1,
						operation: "merge",
					})
					.expect(submitButton)
					.toBeDisabled()
					.expect(amendToggle)
					.toBeDisabled(false)
					.click(amendToggle)
					.expect(amendToggle)
					.toBeChecked(false)
					.expect(amendToggle)
					.toBeDisabled()
					.expect(summaryInput)
					.toHaveValue("my draft");
			}),
	);

	it.effect(
		"disables stale Amend submission when HEAD changes while Amend is active",
		() =>
			Effect.gen(function* () {
				const scene = yield* HtmlScene.make(CommitFormNoDeps, {
					repositoryId: "repo-1",
					headCommitHash: HEAD_HASH,
					stagedCount: 1,
					operation: "none",
				});

				const summaryInput = HtmlLocator.label("Commit summary");
				const amendToggle = HtmlLocator.label("Amend last commit");
				const submitButton = HtmlLocator.role("button", { name: /^Amend/u });

				scene
					.shared(OperationStateKey, { runningByRepository: {} })
					.type(summaryInput, "my draft")
					.click(amendToggle)
					.expectExact(
						LoadAmendContext.make({ repositoryId: "repo-1", generation: 1 }),
					)
					.resolve(
						LoadAmendContext,
						CommitFormMessage.SucceededLoadAmendContext({
							context: {
								kind: "available",
								headHash: HEAD_HASH,
								summary: "old head msg",
								description: "",
								onUpstream: false,
								upstreamName: null,
							},
							generation: 1,
						}),
					)
					.props({
						repositoryId: "repo-1",
						headCommitHash: "9999999999999999999999999999999999999999",
						stagedCount: 1,
						operation: "none",
					})
					.expect(submitButton)
					.toBeDisabled()
					.expect(Locator.attr("data-reason", "commit-disabled"))
					.toHaveText(
						"Last commit changed. Turn Amend off and back on to review it.",
					)
					.keydown(summaryInput, "Enter", { meta: true })
					.expectNone()
					.expect(amendToggle)
					.toBeDisabled(false)
					.click(amendToggle)
					.expect(summaryInput)
					.toHaveValue("my draft");
			}),
	);
});
