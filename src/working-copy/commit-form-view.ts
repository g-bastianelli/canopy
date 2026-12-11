import { View } from "effect/ui";
import { type Html, HtmlKeyboard } from "effect/ui/html";
import { renderCommandErrorNotice } from "../components";
import type { RepositoryOperation } from "../ipc/bindings";
import {
	CommitFormMessage,
	type CommitFormModel,
	resolveAmendDisabledReason,
	resolveCommitDisabledReason,
} from "./commit-form-model";

const commitFieldShortcuts = HtmlKeyboard.shortcuts([
	{
		key: "Enter",
		meta: true,
		whileTyping: true,
		message: CommitFormMessage.Submitted(),
	},
]);

function warningTriangleIcon(h: Html.H<CommitFormMessage>) {
	return h.svg
		.class("commit-amend-warning-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "14",
			height: "14",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M8 2.2 14.2 13.2H1.8L8 2.2Z",
				stroke: "currentColor",
				"stroke-width": "1.35",
				"stroke-linejoin": "round",
			}),
			h.path.attrs({
				d: "M8 6.2v3.3M8 11.4v.2",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
			}),
		);
}

function submitButtonLabel(amend: boolean, submitting: boolean): string {
	if (submitting) {
		return amend ? "Amending\u2026" : "Committing\u2026";
	}
	return amend ? "Amend commit" : "Commit";
}

function shouldShowUpstreamWarning(
	model: CommitFormModel,
	headCommitHash: string | null,
	amendDisabledReason: string | null,
): boolean {
	return (
		model.amend &&
		!model.loadingAmend &&
		amendDisabledReason === null &&
		model.amendOnUpstream &&
		model.amendHeadHash !== null &&
		model.amendHeadHash === headCommitHash
	);
}

export function renderCommitForm(
	h: Html.H<CommitFormMessage>,
	props: {
		readonly headCommitHash: string | null;
		readonly stagedCount: number;
		readonly operation: RepositoryOperation;
	},
	model: CommitFormModel,
	gate: { readonly busy: boolean; readonly operation: string | null },
): View.Content<CommitFormMessage> {
	const amendDisabledReason = resolveAmendDisabledReason(
		props.headCommitHash,
		props.operation,
	);
	const commitDisabledReason = resolveCommitDisabledReason({
		summary: model.summary,
		stagedCount: props.stagedCount,
		headCommitHash: props.headCommitHash,
		amend: model.amend,
		loadingAmend: model.loadingAmend,
		amendHeadHash: model.amendHeadHash,
		amendDisabledReason,
		submitting: model.submitting,
		busy: gate.busy,
		runningOperation: gate.operation,
	});
	const fieldsDisabled = gate.busy || model.submitting || model.loadingAmend;
	const amendToggleDisabled =
		gate.busy ||
		model.submitting ||
		(!model.amend && amendDisabledReason !== null);
	const showUpstreamWarning = shouldShowUpstreamWarning(
		model,
		props.headCommitHash,
		amendDisabledReason,
	);

	const amendReasonId = "commit-amend-disabled-reason";
	const commitReasonId = "commit-form-disabled-reason";
	const summaryInputId = "commit-form-summary";
	const descriptionInputId = "commit-form-description";

	return h.form
		.class("commit-form")
		.attrs({
			"aria-label": "Commit changes",
			"data-form": "commit",
			novalidate: "",
		})
		.on("submit", CommitFormMessage.Submitted())
		.children(
			h.div.class("commit-form-header").children(
				h.span.class("commit-form-kicker").children("Commit"),
				h.label
					.class(
						"commit-amend-toggle",
						...(amendToggleDisabled ? ["commit-amend-toggle-disabled"] : []),
					)
					.attrs(
						amendDisabledReason !== null ? { title: amendDisabledReason } : {},
					)
					.children(
						h.input
							.attr("type", "checkbox")
							.class("commit-amend-checkbox")
							.attrs({
								"aria-label": "Amend last commit",
								...(amendDisabledReason !== null
									? { "aria-describedby": amendReasonId }
									: {}),
							})
							.checked(model.amend)
							.disabled(amendToggleDisabled)
							.on("change", () => CommitFormMessage.ToggledAmend()),
						h.span.class("commit-amend-label").children("Amend"),
					),
			),
			amendDisabledReason !== null
				? h.p
						.attrs({ id: amendReasonId, "data-reason": "amend-disabled" })
						.class("commit-form-hint")
						.children(amendDisabledReason)
				: View.text(""),
			h.div.class("commit-form-scroll").children(
				showUpstreamWarning
					? h.div
							.class("commit-amend-warning")
							.attrs({ role: "status", "data-warning": "amend-upstream" })
							.children(
								warningTriangleIcon(h),
								h.span.children(
									model.amendUpstreamName !== null
										? `Last commit is already on ${model.amendUpstreamName}. A force push will be needed after amending.`
										: "Last commit is already on the branch's upstream. A force push will be needed after amending.",
								),
							)
					: View.text(""),
				h.div.class("commit-form-fields").children(
					h.label
						.attr("for", summaryInputId)
						.class("commit-field-sr-label")
						.children("Commit summary"),
					h.input
						.attrs({
							id: summaryInputId,
							name: "summary",
							type: "text",
							placeholder: "Summary (required)",
							autocomplete: "off",
						})
						.class("commit-summary-input")
						.disabled(fieldsDisabled)
						.value(model.summary)
						.on("input", ({ value }) =>
							CommitFormMessage.UpdatedSummary({ value }),
						)
						.on("keydown", commitFieldShortcuts, { preventDefault: true }),
					h.label
						.attr("for", descriptionInputId)
						.class("commit-field-sr-label")
						.children("Commit description"),
					h.textarea
						.attrs({
							id: descriptionInputId,
							name: "description",
							placeholder: "Description (optional)",
							rows: "2",
						})
						.class("commit-description-input")
						.disabled(fieldsDisabled)
						.value(model.description)
						.on("input", ({ value }) =>
							CommitFormMessage.UpdatedDescription({ value }),
						)
						.on("keydown", commitFieldShortcuts, { preventDefault: true }),
				),
				model.amendError !== null
					? h.div.class("working-copy-commit-error").children(
							renderCommandErrorNotice(h, {
								action: "Load last commit for amend",
								error: model.amendError,
								onDismiss: CommitFormMessage.DismissedAmendError(),
							}),
						)
					: View.text(""),
				model.commitError !== null
					? h.div.class("working-copy-commit-error").children(
							renderCommandErrorNotice(h, {
								action: model.commitErrorAction ?? "Commit",
								error: model.commitError,
								onDismiss: CommitFormMessage.DismissedCommitError(),
							}),
						)
					: View.text(""),
			),
			commitDisabledReason !== null
				? h.p
						.attrs({ id: commitReasonId, "data-reason": "commit-disabled" })
						.class("commit-form-hint")
						.children(commitDisabledReason)
				: View.text(""),
			h.div.class("commit-form-actions").children(
				h.button
					.attr("type", "submit")
					.class("shell-button", "shell-button-primary", "commit-submit-button")
					.disabled(commitDisabledReason !== null)
					.attrs({
						...(model.submitting ? { "aria-busy": "true" } : {}),
						...(commitDisabledReason !== null
							? { "aria-describedby": commitReasonId }
							: {}),
					})
					.children(
						h.span.children(submitButtonLabel(model.amend, model.submitting)),
						h.kbd.class("commit-shortcut-hint").children("\u2318\u21B5"),
					),
			),
		);
}
