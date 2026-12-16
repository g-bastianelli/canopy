import { describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type {
	BranchPullRequestBadge,
	PullRequestUnavailableReason,
} from "../ipc/bindings";
import {
	renderMergedBranchCleanupButton,
	renderPullRequestBadge,
} from "./pull-request-badge";
import { renderPullRequestUnavailableNotice } from "./pull-request-notice";
import { isPullRequestState } from "./pull-requests-ipc-schemas";

const BadgeHarnessMessage = UiSchema.TaggedEnum({
	ClickedBadge: { url: Schema.String },
	ClickedDelete: { branchName: Schema.String },
	ClickedDismiss: {},
});

const PullRequestStateSchema = Schema.declare(isPullRequestState);
const UnavailableReasonSchema = Schema.Literals([
	"ghMissing",
	"ghLoggedOut",
	"ghFailed",
]);

const BadgeHarness = Html.component({
	name: "PullRequestBadgeHarness",
	props: Schema.Struct({
		number: Schema.Finite,
		state: PullRequestStateSchema,
		canOfferCleanup: Schema.Boolean,
		busy: Schema.Boolean,
		unavailableReason: Schema.NullOr(UnavailableReasonSchema),
	}),
	model: Schema.Struct({
		openedUrl: Schema.NullOr(Schema.String),
		deletedBranch: Schema.NullOr(Schema.String),
		dismissed: Schema.Boolean,
	}),
	message: BadgeHarnessMessage,
}).make({
	init: () => ({
		openedUrl: null,
		deletedBranch: null,
		dismissed: false,
	}),
	update: {
		ClickedBadge: ($, { url }) => $.evolve({ openedUrl: url }),
		ClickedDelete: ($, { branchName }) =>
			$.evolve({ deletedBranch: branchName }),
		ClickedDismiss: ($) => $.evolve({ dismissed: true }),
	},
	view: (h, model) => {
		const badge: BranchPullRequestBadge = {
			number: h.props.number,
			state: h.props.state,
			headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			updatedAt: "2026-12-10T10:00:00Z",
			url: `https://github.com/g-bastianelli/canopy/pull/${h.props.number}`,
			evaluatedTip: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			canOfferCleanup: h.props.canOfferCleanup,
		};
		const reason: PullRequestUnavailableReason | null =
			h.props.unavailableReason;
		return h.div
			.attrs({
				"data-opened-url": model.openedUrl ?? "",
				"data-deleted-branch": model.deletedBranch ?? "",
				"data-dismissed": String(model.dismissed),
			})
			.children(
				renderPullRequestBadge(h, badge, {
					onOpenUrl: BadgeHarnessMessage.ClickedBadge({ url: badge.url }),
				}),
				h.props.canOfferCleanup
					? renderMergedBranchCleanupButton(h, {
							branchName: "feat/merged",
							busy: h.props.busy,
							busyReason: "Unavailable while fetch is running",
							onDeleteBranch: BadgeHarnessMessage.ClickedDelete({
								branchName: "feat/merged",
							}),
						})
					: h.span(""),
				reason !== null
					? renderPullRequestUnavailableNotice(
							h,
							{
								repositoryName: "canopy",
								reason,
								message:
									reason === "ghMissing"
										? "GitHub CLI (gh) is not installed."
										: reason === "ghLoggedOut"
											? "GitHub CLI (gh) is not logged in to github.com."
											: "GitHub pull request lookup failed.",
								fixCommand:
									reason === "ghMissing"
										? "brew install gh && gh auth login"
										: reason === "ghLoggedOut"
											? "gh auth login"
											: "gh auth status",
								details: reason === "ghFailed" ? "HTTP 502 Bad Gateway" : null,
							},
							BadgeHarnessMessage.ClickedDismiss(),
						)
					: h.span(""),
			);
	},
});

describe("Pull request badges, cleanup button, and unavailable notice", () => {
	it.effect(
		"renders PR number and state for open, draft, merged, and closed badges and emits open URL (AC-047, AC-048)",
		() =>
			Effect.gen(function* () {
				for (const [state, label, num] of [
					["open", "Open", 101],
					["draft", "Draft", 102],
					["merged", "Merged", 103],
					["closed", "Closed", 104],
				] as const) {
					const scene = yield* HtmlScene.make(BadgeHarness, {
						number: num,
						state,
						canOfferCleanup: state === "merged",
						busy: false,
						unavailableReason: null,
					});

					const badgeBtn = HtmlLocator.role("button", {
						name: new RegExp(`Pull request #${num} \\(${label}\\)`, "u"),
					});
					scene
						.expect(badgeBtn)
						.toHaveText(`#${num}`)
						.expect(badgeBtn)
						.toHaveAttribute(
							"title",
							`Pull request #${num} (${label}) — Open on GitHub`,
						)
						.expect(
							Locator.inside(badgeBtn, Locator.className("pr-badge-icon")),
						)
						.toExist()
						.click(badgeBtn)
						.expectNone()
						.expect(
							Locator.attr(
								"data-opened-url",
								`https://github.com/g-bastianelli/canopy/pull/${num}`,
							),
						)
						.toExist();
				}
			}),
	);

	it.effect(
		"offers Delete <branch> for merged branches and disables it while an operation runs (AC-050, AC-071)",
		() =>
			Effect.gen(function* () {
				const readyScene = yield* HtmlScene.make(BadgeHarness, {
					number: 55,
					state: "merged",
					canOfferCleanup: true,
					busy: false,
					unavailableReason: null,
				});
				const deleteBtn = HtmlLocator.role("button", {
					name: "Delete feat/merged",
				});
				readyScene
					.expect(deleteBtn)
					.toHaveText("")
					.expect(deleteBtn)
					.toBeDisabled(false)
					.click(deleteBtn)
					.expectNone()
					.expect(Locator.attr("data-deleted-branch", "feat/merged"))
					.toExist();

				const busyScene = yield* HtmlScene.make(BadgeHarness, {
					number: 55,
					state: "merged",
					canOfferCleanup: true,
					busy: true,
					unavailableReason: null,
				});
				busyScene
					.expect(deleteBtn)
					.toBeDisabled()
					.expect(deleteBtn)
					.toHaveAttribute("title", "Unavailable while fetch is running");
			}),
	);

	it.effect(
		"renders unavailable notice with reason and terminal fix command for missing, logged-out, and failing gh (AC-049)",
		() =>
			Effect.gen(function* () {
				for (const [reason, expectedCmd] of [
					["ghMissing", "brew install gh && gh auth login"],
					["ghLoggedOut", "gh auth login"],
					["ghFailed", "gh auth status"],
				] as const) {
					const scene = yield* HtmlScene.make(BadgeHarness, {
						number: 1,
						state: "open",
						canOfferCleanup: false,
						busy: false,
						unavailableReason: reason,
					});
					const notice = Locator.attr("data-pr-unavailable-reason", reason);
					scene
						.expect(notice)
						.toHaveText(new RegExp(expectedCmd, "u"))
						.click(HtmlLocator.role("button", { name: "Dismiss" }))
						.expectNone()
						.expect(Locator.attr("data-dismissed", "true"))
						.toExist();
				}
			}),
	);
});
