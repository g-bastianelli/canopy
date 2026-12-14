import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { type OperationGate, renderCommandErrorNotice } from "../components";
import type {
	CommandError,
	InteractiveRebaseAction,
	InteractiveRebasePlan,
} from "../ipc/bindings";
import {
	countResultingCommits,
	describeRowCombineMetadata,
	INTERACTIVE_REBASE_ACTIONS,
	type InteractiveRebaseListState,
	type InteractiveRebaseRow,
	type RowCombineMetadata,
	validateInteractiveRebaseList,
} from "./interactive-rebase-list";

export interface InteractiveRebaseViewHandlers<Msg> {
	readonly onMoveUp: (index: number) => Msg;
	readonly onMoveDown: (index: number) => Msg;
	readonly onChangeAction: (oid: string, rawAction: string) => Msg;
	readonly onUpdateRewordMessage: (oid: string, value: string) => Msg;
	readonly onUpdateSquashMessage: (anchorOid: string, value: string) => Msg;
	readonly onDismissError: Msg;
	readonly onStart: Msg;
	readonly onCancel: Msg;
}

function pluralCommits(count: number): string {
	return count === 1 ? "1 commit" : `${count} commits`;
}

const ACTION_LABELS: Readonly<Record<InteractiveRebaseAction, string>> = {
	pick: "Pick",
	reword: "Reword",
	squash: "Squash",
	fixup: "Fixup",
	drop: "Drop",
};

function actionLabel(action: InteractiveRebaseAction): string {
	return ACTION_LABELS[action];
}

function moveArrowIcon<Msg>(h: Html.H<Msg>, direction: "up" | "down") {
	const d =
		direction === "up" ? "M4.5 9.5 8 6l3.5 3.5" : "M4.5 6.5 8 10l3.5-3.5";
	return h.svg
		.attrs({
			viewBox: "0 0 16 16",
			width: "12",
			height: "12",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d,
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}

function renderRowEditors<Msg>(
	h: Html.H<Msg>,
	row: InteractiveRebaseRow,
	meta: RowCombineMetadata | undefined,
	disabled: boolean,
	handlers: InteractiveRebaseViewHandlers<Msg>,
): ReadonlyArray<View.Content<Msg>> {
	const editors: Array<View.Content<Msg>> = [];
	if (row.action === "reword") {
		const id = `rebase-reword-${row.oid}`;
		editors.push(
			h.div.class("interactive-rebase-editor").children(
				h.label
					.attr("for", id)
					.class("interactive-rebase-editor-label")
					.children(`Commit message for ${row.shortOid}`),
				h.textarea
					.attrs({
						id,
						rows: "3",
						"data-rebase-reword-message": row.oid,
						"aria-label": `Commit message for reword ${row.shortOid}`,
					})
					.class("branch-dialog-input", "interactive-rebase-textarea")
					.disabled(disabled)
					.value(row.rewordMessage)
					.on("input", ({ value }) =>
						handlers.onUpdateRewordMessage(row.oid, value),
					),
			),
		);
	}
	if (meta?.isIntermediateSquash) {
		editors.push(
			h.p
				.class("interactive-rebase-combine-note")
				.children("Combined into the squash message below."),
		);
	}
	if (meta?.isSquashHost && meta.squashGroup !== null) {
		const group = meta.squashGroup;
		const id = `rebase-squash-${group.anchorOid}`;
		editors.push(
			h.div.class("interactive-rebase-editor").children(
				h.label
					.attr("for", id)
					.class("interactive-rebase-editor-label")
					.children(
						`Combined commit message (${pluralCommits(meta.combinedCommitCount)})`,
					),
				h.textarea
					.attrs({
						id,
						rows: "4",
						"data-rebase-squash-message": group.anchorOid,
						"aria-label": `Combined commit message for ${group.anchorOid.slice(0, 7)}`,
					})
					.class("branch-dialog-input", "interactive-rebase-textarea")
					.disabled(disabled)
					.value(group.message)
					.on("input", ({ value }) =>
						handlers.onUpdateSquashMessage(group.anchorOid, value),
					),
			),
		);
	}
	return editors;
}

function renderCommitRow<Msg>(
	h: Html.H<Msg>,
	row: InteractiveRebaseRow,
	index: number,
	total: number,
	meta: RowCombineMetadata | undefined,
	disabled: boolean,
	handlers: InteractiveRebaseViewHandlers<Msg>,
) {
	const isCombined = row.action === "squash" || row.action === "fixup";
	const rowClasses = [
		"interactive-rebase-row",
		`interactive-rebase-row-${row.action}`,
		...(isCombined ? ["interactive-rebase-row-combined"] : []),
	];
	return h.li
		.key(row.oid)
		.class(...rowClasses)
		.attrs({
			"data-rebase-oid": row.oid,
			"data-rebase-action": row.action,
		})
		.children(
			h.div.class("interactive-rebase-row-main").children(
				h.div.class("interactive-rebase-reorder").children(
					h.button
						.attr("type", "button")
						.class("interactive-rebase-move-btn")
						.attrs({
							"aria-label": `Move ${row.shortOid} up`,
							title: "Move up",
							"data-rebase-move": "up",
						})
						.disabled(disabled || index === 0)
						.on("click", handlers.onMoveUp(index))
						.children(moveArrowIcon(h, "up")),
					h.button
						.attr("type", "button")
						.class("interactive-rebase-move-btn")
						.attrs({
							"aria-label": `Move ${row.shortOid} down`,
							title: "Move down",
							"data-rebase-move": "down",
						})
						.disabled(disabled || index === total - 1)
						.on("click", handlers.onMoveDown(index))
						.children(moveArrowIcon(h, "down")),
				),
				h.select
					.class(
						"interactive-rebase-action-select",
						`interactive-rebase-action-${row.action}`,
					)
					.attrs({
						"aria-label": `Action for ${row.shortOid}`,
						"data-rebase-action-select": row.oid,
					})
					.disabled(disabled)
					.value(row.action)
					.on("change", ({ value }) => handlers.onChangeAction(row.oid, value))
					.children(
						...INTERACTIVE_REBASE_ACTIONS.map((action) =>
							h.option
								.attr("value", action)
								.selected(row.action === action)
								.children(actionLabel(action)),
						),
					),
				h.span.class("branch-dialog-sha").children(row.shortOid),
				h.span.class("interactive-rebase-subject").children(row.subject),
				h.span.class("interactive-rebase-author").children(row.authorName),
			),
			...renderRowEditors(h, row, meta, disabled, handlers),
		);
}

export function renderInteractiveRebaseDialog<Msg>(
	h: Html.H<Msg>,
	plan: InteractiveRebasePlan,
	list: InteractiveRebaseListState,
	gate: OperationGate,
	submitting: boolean,
	submitError: CommandError | null,
	handlers: InteractiveRebaseViewHandlers<Msg>,
) {
	const validationError = validateInteractiveRebaseList(list);
	const metadata = describeRowCombineMetadata(list);
	const resultingCount = countResultingCommits(list);
	const upstream = plan.upstream ?? "the upstream";
	const controlsDisabled = gate.busy || submitting;
	const startDisabled = controlsDisabled || validationError !== null;
	const startTitle = gate.busy
		? `Unavailable while ${gate.operation ?? "a git operation"} is running`
		: (validationError ?? undefined);
	const resultSummary =
		resultingCount === 0
			? `${pluralCommits(list.rows.length)} \u2192 0 commits (all dropped)`
			: `${pluralCommits(list.rows.length)} \u2192 ${pluralCommits(resultingCount)}`;

	return h.dialog
		.modal(true)
		.class("branch-dialog", "interactive-rebase-dialog")
		.attrs({
			"aria-labelledby": "interactive-rebase-dialog-title",
			"data-dialog": "interactive-rebase",
		})
		.on("cancel", handlers.onCancel)
		.children(
			h.div.class("interactive-rebase-shell").children(
				h.div
					.class("branch-dialog-header")
					.children(
						h.h2
							.attrs({ id: "interactive-rebase-dialog-title" })
							.class("branch-dialog-title")
							.children(`Interactive rebase ${plan.branch}`),
						h.p
							.class("branch-dialog-context")
							.children(
								`Rewriting ${pluralCommits(plan.commits.length)} after `,
								h.span.class("branch-dialog-sha").children(plan.baseShortOid),
								plan.baseSubject.length > 0 ? ` ${plan.baseSubject}` : "",
								" \u2014 oldest first.",
							),
					),
				plan.upstreamCommitCount > 0
					? h.div
							.class("branch-dialog-warning")
							.attrs({ role: "alert", "data-warning": "force-push" })
							.children(
								h.strong.children("Force push needed afterward"),
								h.p.children(
									`${pluralCommits(plan.upstreamCommitCount)} in this range ${plan.upstreamCommitCount === 1 ? "is" : "are"} already on ${upstream}. Updating it after the rebase needs a force push with lease.`,
								),
							)
					: View.text(""),
				h.ol
					.class("interactive-rebase-list")
					.attrs({ "aria-label": "Commits to rebase" })
					.children(
						...list.rows.map((row, index) =>
							renderCommitRow(
								h,
								row,
								index,
								list.rows.length,
								metadata.get(row.oid),
								controlsDisabled,
								handlers,
							),
						),
					),
				submitError !== null
					? h.div.class("interactive-rebase-submit-error").children(
							renderCommandErrorNotice(h, {
								action: "Interactive rebase",
								error: submitError,
								onDismiss: handlers.onDismissError,
							}),
						)
					: View.text(""),
				validationError !== null
					? h.div
							.class("branch-dialog-error", "interactive-rebase-validation")
							.attrs({
								role: "alert",
								"data-reason": "interactive-rebase-invalid",
							})
							.children(validationError)
					: gate.busy
						? h.p
								.class("branch-dialog-copy-muted")
								.attrs({
									role: "status",
									"data-reason": "interactive-rebase-busy",
								})
								.children(
									`Unavailable while ${gate.operation ?? "a git operation"} is running.`,
								)
						: View.text(""),
				h.div.class("interactive-rebase-footer").children(
					h.span.class("interactive-rebase-summary").children(resultSummary),
					h.div.class("branch-dialog-actions").children(
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-ghost")
							.disabled(submitting)
							.on("click", handlers.onCancel)
							.children("Cancel"),
						h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-primary")
							.disabled(startDisabled)
							.attrs({
								...(startTitle !== undefined ? { title: startTitle } : {}),
								...(submitting ? { "aria-busy": "true" } : {}),
							})
							.on("click", handlers.onStart)
							.children(submitting ? "Starting rebase\u2026" : "Start rebase"),
					),
				),
			),
		);
}
