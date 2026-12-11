import { Schema } from "effect";
import { UiSchema, View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
	OperationStateKey,
	readOperationGate,
	renderCloseIcon,
} from "../components";
import { StashEntrySchema } from "./stash-ipc-schemas";

const StashDetailPanelMessage = UiSchema.TaggedEnum({
	ClickedApply: {},
	ClickedPop: {},
	ClickedDrop: {},
	ClickedBaseCommit: {},
	ClickedClose: {},
});

export const StashDetailPanelEvents = UiSchema.TaggedEnum({
	RequestedApply: {
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.String,
	},
	RequestedPop: {
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.String,
	},
	RequestedDrop: {
		stashHash: Schema.String,
		stashSelector: Schema.NullOr(Schema.String),
		stashMessage: Schema.String,
	},
	SelectedBaseCommit: { hash: Schema.String },
	RequestedClose: {},
});
export type StashDetailPanelEvents = typeof StashDetailPanelEvents.Type;

function padTwo(value: number): string {
	return String(value).padStart(2, "0");
}

function toValidDate(timestampSeconds: number): Date | null {
	if (!Number.isFinite(timestampSeconds)) {
		return null;
	}
	const date = new Date(timestampSeconds * 1000);
	return Number.isNaN(date.getTime()) ? null : date;
}

function formatStashTimestamp(timestampSeconds: number): string {
	const date = toValidDate(timestampSeconds);
	if (date === null) {
		return "Unknown date";
	}
	const year = date.getFullYear();
	const month = padTwo(date.getMonth() + 1);
	const day = padTwo(date.getDate());
	const hours = padTwo(date.getHours());
	const minutes = padTwo(date.getMinutes());
	const seconds = padTwo(date.getSeconds());
	return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

function arrowUpRightIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("commit-parent-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "11",
			height: "11",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M4.5 11.5 11.5 4.5M6 4.5h5.5V10",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}

export const StashDetailPanel = Html.component({
	name: "StashDetailPanel",
	props: Schema.Struct({
		repositoryId: Schema.String,
		stash: StashEntrySchema,
		hasBaseCommit: Schema.Boolean,
	}),
	model: Schema.Struct({}),
	message: StashDetailPanelMessage,
	events: StashDetailPanelEvents,
	reads: { operations: OperationStateKey },
}).make({
	init: () => ({}),
	update: {
		ClickedApply: ($) => {
			if (readOperationGate($.reads.operations, $.props.repositoryId).busy) {
				return $.model;
			}
			return $.emit(
				StashDetailPanelEvents.RequestedApply({
					stashHash: $.props.stash.hash,
					stashSelector: $.props.stash.selector,
					stashMessage: $.props.stash.message,
				}),
			);
		},
		ClickedPop: ($) => {
			if (readOperationGate($.reads.operations, $.props.repositoryId).busy) {
				return $.model;
			}
			return $.emit(
				StashDetailPanelEvents.RequestedPop({
					stashHash: $.props.stash.hash,
					stashSelector: $.props.stash.selector,
					stashMessage: $.props.stash.message,
				}),
			);
		},
		ClickedDrop: ($) => {
			if (readOperationGate($.reads.operations, $.props.repositoryId).busy) {
				return $.model;
			}
			return $.emit(
				StashDetailPanelEvents.RequestedDrop({
					stashHash: $.props.stash.hash,
					stashSelector: $.props.stash.selector,
					stashMessage: $.props.stash.message,
				}),
			);
		},
		ClickedBaseCommit: ($) =>
			$.props.hasBaseCommit
				? $.emit(
						StashDetailPanelEvents.SelectedBaseCommit({
							hash: $.props.stash.baseCommit,
						}),
					)
				: $.model,
		ClickedClose: ($) => $.emit(StashDetailPanelEvents.RequestedClose()),
	},
	view: (h) => {
		const stash = h.props.stash;
		const gate = readOperationGate(h.reads.operations, h.props.repositoryId);
		const busyTitle = gate.busy
			? `Unavailable while ${gate.operation ?? "a git operation"} is running`
			: undefined;
		const date = toValidDate(stash.timestamp);
		const isoDate = date !== null ? date.toISOString() : null;

		return h.aside
			.class("stash-detail-panel")
			.attrs({
				"aria-label": "Stash details",
				"data-panel": "stash-detail",
				"data-stash-hash": stash.hash,
			})
			.children(
				h.div.class("stash-detail-header").children(
					h.div
						.class("commit-detail-header-title")
						.children(
							h.span.class("commit-detail-kicker").children("Stash"),
							h.code
								.class("commit-detail-short-sha")
								.attrs({ title: stash.hash })
								.children(stash.hash.slice(0, 7)),
						),
					h.button
						.attr("type", "button")
						.class("commit-detail-close")
						.attrs({
							"aria-label": "Close stash detail",
							title: "Close detail",
						})
						.on("click", StashDetailPanelMessage.ClickedClose())
						.children(renderCloseIcon(h, 14)),
				),
				h.div.class("stash-detail-body").children(
					h.section
						.class("commit-detail-meta-section")
						.attrs({ "aria-label": "Stash metadata" })
						.children(
							h.h2.class("commit-detail-subject").children(stash.message),
							h.dl.class("commit-detail-facts").children(
								h.div.class("commit-detail-fact").children(
									h.dt.children("Saved"),
									h.dd.children(
										h.time
											.class("commit-detail-date")
											.attrs(isoDate !== null ? { dateTime: isoDate } : {})
											.children(formatStashTimestamp(stash.timestamp)),
									),
								),
								h.div.class("commit-detail-fact").children(
									h.dt.children("Base commit"),
									h.dd.children(
										h.props.hasBaseCommit
											? h.button
													.attr("type", "button")
													.class("commit-parent-chip")
													.attrs({
														title: `Select base commit ${stash.baseCommit}`,
														"data-base-commit": stash.baseCommit,
													})
													.on(
														"click",
														StashDetailPanelMessage.ClickedBaseCommit(),
													)
													.children(
														arrowUpRightIcon(h),
														stash.baseCommit.slice(0, 7),
													)
											: h.span
													.class("commit-parent-unavailable")
													.attrs({ title: stash.baseCommit })
													.children(stash.baseCommit.slice(0, 7)),
									),
								),
								h.div
									.class("commit-detail-fact-hash")
									.children(
										h.dt.children("Stash hash"),
										h.dd.children(
											h.code.class("commit-hash-full").children(stash.hash),
										),
									),
							),
						),
					h.section
						.class("stash-detail-actions")
						.attrs({ "aria-label": "Stash actions" })
						.children(
							h.button
								.attr("type", "button")
								.class("shell-button", "shell-button-primary")
								.disabled(gate.busy)
								.attrs({
									"data-stash-action": "apply",
									...(busyTitle !== undefined ? { title: busyTitle } : {}),
								})
								.on("click", StashDetailPanelMessage.ClickedApply())
								.children("Apply"),
							h.button
								.attr("type", "button")
								.class("shell-button", "shell-button-secondary")
								.disabled(gate.busy)
								.attrs({
									"data-stash-action": "pop",
									...(busyTitle !== undefined ? { title: busyTitle } : {}),
								})
								.on("click", StashDetailPanelMessage.ClickedPop())
								.children("Pop"),
							h.button
								.attr("type", "button")
								.class("shell-button", "shell-button-danger")
								.disabled(gate.busy)
								.attrs({
									"data-stash-action": "drop",
									...(busyTitle !== undefined ? { title: busyTitle } : {}),
								})
								.on("click", StashDetailPanelMessage.ClickedDrop())
								.children("Drop\u2026"),
						),
					View.text(""),
				),
			);
	},
});
