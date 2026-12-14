import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { OperationGate } from "../components";
import type { ActiveRepositoryOperation } from "./operations-ipc-schemas";

export type OperationBannerPendingAction = "continue" | "skip" | "abort";

function assertNeverOperation(value: never): never {
	throw new Error(`Unexpected repository operation: ${JSON.stringify(value)}`);
}

function formatOperationName(operation: ActiveRepositoryOperation): string {
	switch (operation) {
		case "merge": {
			return "Merge";
		}
		case "rebase": {
			return "Rebase";
		}
		case "cherryPick": {
			return "Cherry-pick";
		}
		default: {
			return assertNeverOperation(operation);
		}
	}
}

export function formatOperationNoun(
	operation: ActiveRepositoryOperation,
): string {
	switch (operation) {
		case "merge": {
			return "merge";
		}
		case "rebase": {
			return "rebase";
		}
		case "cherryPick": {
			return "cherry-pick";
		}
		default: {
			return assertNeverOperation(operation);
		}
	}
}

function bannerWarningIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("operation-banner-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "16",
			height: "16",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M8 2.2 14.2 13H1.8L8 2.2Z",
				stroke: "currentColor",
				"stroke-width": "1.4",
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

function formatConflictCountDetail(conflictedCount: number): string {
	return conflictedCount === 1
		? "1 conflicted file remaining"
		: `${conflictedCount} conflicted files remaining`;
}

function busyTitle(gate: OperationGate): string | undefined {
	return gate.busy
		? `Unavailable while ${gate.operation ?? "a git operation"} is running`
		: undefined;
}

interface OperationBannerButton<Msg> {
	readonly label: string;
	readonly disabled: boolean;
	readonly busy?: boolean;
	readonly title?: string;
	readonly onClick: Msg;
}

/**
 * Shared warning banner for in-progress repository operations and conflicted
 * stash applies (AC-062, AC-078, AC-092, AC-063, DESIGN.md § Banners).
 */
function renderOperationBanner<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly operationKind: string;
		readonly title: string;
		readonly detail: string;
		readonly resolveConflictsAction?: OperationBannerButton<Msg>;
		readonly continueAction?: OperationBannerButton<Msg>;
		readonly skipAction?: OperationBannerButton<Msg>;
		readonly abortAction: OperationBannerButton<Msg>;
	},
): View.Content<Msg> {
	return h.section
		.class("operation-banner")
		.attrs({
			role: "region",
			"aria-label": options.title,
			"data-banner": "operation",
			"data-operation": options.operationKind,
		})
		.children(
			h.div
				.class("operation-banner-body")
				.children(
					bannerWarningIcon(h),
					h.div
						.class("operation-banner-copy")
						.children(
							h.strong.class("operation-banner-title").children(options.title),
							h.span.class("operation-banner-detail").children(options.detail),
						),
				),
			h.div.class("operation-banner-actions").children(
				options.resolveConflictsAction !== undefined
					? h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-secondary")
							.disabled(options.resolveConflictsAction.disabled)
							.attrs({
								"data-operation-action": "resolve-conflicts",
								...(options.resolveConflictsAction.title !== undefined
									? { title: options.resolveConflictsAction.title }
									: {}),
							})
							.on("click", options.resolveConflictsAction.onClick)
							.children(options.resolveConflictsAction.label)
					: View.text(""),
				options.continueAction !== undefined
					? h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-primary")
							.disabled(options.continueAction.disabled)
							.attrs({
								"data-operation-action": "continue",
								...(options.continueAction.busy === true
									? { "aria-busy": "true" }
									: {}),
								...(options.continueAction.title !== undefined
									? { title: options.continueAction.title }
									: {}),
							})
							.on("click", options.continueAction.onClick)
							.children(options.continueAction.label)
					: View.text(""),
				options.skipAction !== undefined
					? h.button
							.attr("type", "button")
							.class("shell-button", "shell-button-secondary")
							.disabled(options.skipAction.disabled)
							.attrs({
								"data-operation-action": "skip",
								...(options.skipAction.busy === true
									? { "aria-busy": "true" }
									: {}),
								...(options.skipAction.title !== undefined
									? { title: options.skipAction.title }
									: {}),
							})
							.on("click", options.skipAction.onClick)
							.children(options.skipAction.label)
					: View.text(""),
				h.button
					.attr("type", "button")
					.class("shell-button", "shell-button-danger")
					.disabled(options.abortAction.disabled)
					.attrs({
						"data-operation-action": "abort",
						...(options.abortAction.busy === true
							? { "aria-busy": "true" }
							: {}),
						...(options.abortAction.title !== undefined
							? { title: options.abortAction.title }
							: {}),
					})
					.on("click", options.abortAction.onClick)
					.children(options.abortAction.label),
			),
		);
}

export function renderRepositoryOperationBanner<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly operation: ActiveRepositoryOperation;
		readonly conflictedCount: number;
		readonly canSkipOperation: boolean;
		readonly gate: OperationGate;
		readonly pendingAction: OperationBannerPendingAction | null;
		readonly showResolveConflicts: boolean;
		readonly onResolveConflicts?: Msg;
		readonly onContinue: Msg;
		readonly onSkip: Msg;
		readonly onAbort: Msg;
	},
): View.Content<Msg> {
	const name = formatOperationName(options.operation);
	const noun = formatOperationNoun(options.operation);
	const isBusy = options.gate.busy || options.pendingAction !== null;
	const runningTitle = busyTitle(options.gate);
	const detail =
		options.conflictedCount > 0
			? formatConflictCountDetail(options.conflictedCount)
			: options.canSkipOperation
				? "All conflicts resolved \u2014 resolution leaves nothing to commit"
				: "All conflicts resolved";

	const continueTitle =
		runningTitle ??
		(options.conflictedCount > 0
			? "Resolve all conflicted files before continuing"
			: `Continue ${noun}`);
	const skipTitle =
		runningTitle ?? `Drop this empty commit and continue ${noun}`;
	const abortTitle =
		runningTitle ?? `Abort ${noun} and restore the previous state`;

	return renderOperationBanner(h, {
		operationKind: options.operation,
		title: `${name} in progress`,
		detail,
		...(options.showResolveConflicts &&
		options.conflictedCount > 0 &&
		options.onResolveConflicts !== undefined
			? {
					resolveConflictsAction: {
						label: "Resolve conflicts",
						disabled: false,
						onClick: options.onResolveConflicts,
					},
				}
			: {}),
		continueAction: {
			label:
				options.pendingAction === "continue" ? "Continuing\u2026" : "Continue",
			disabled: isBusy || options.conflictedCount > 0,
			busy: options.pendingAction === "continue",
			title: continueTitle,
			onClick: options.onContinue,
		},
		...(options.operation !== "merge" && options.canSkipOperation
			? {
					skipAction: {
						label: options.pendingAction === "skip" ? "Skipping\u2026" : "Skip",
						disabled: isBusy,
						busy: options.pendingAction === "skip",
						title: skipTitle,
						onClick: options.onSkip,
					},
				}
			: {}),
		abortAction: {
			label: options.pendingAction === "abort" ? "Aborting\u2026" : "Abort",
			disabled: isBusy,
			busy: options.pendingAction === "abort",
			title: abortTitle,
			onClick: options.onAbort,
		},
	});
}

/**
 * Banner for a conflicted stash apply held by Canopy: it names the stash and
 * offers Abort only, never Continue (AC-029, DESIGN.md § Banners).
 */
export function renderStashApplyBanner<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly stashMessage: string;
		readonly conflictedCount: number;
		readonly gate: OperationGate;
		readonly aborting: boolean;
		readonly showResolveConflicts: boolean;
		readonly onResolveConflicts: Msg;
		readonly onAbort: Msg;
	},
): View.Content<Msg> {
	return renderOperationBanner(h, {
		operationKind: "stashApply",
		title: `Stash \u201C${options.stashMessage}\u201D applied with conflicts`,
		detail: formatConflictCountDetail(options.conflictedCount),
		...(options.showResolveConflicts && options.conflictedCount > 0
			? {
					resolveConflictsAction: {
						label: "Resolve conflicts",
						disabled: false,
						onClick: options.onResolveConflicts,
					},
				}
			: {}),
		abortAction: {
			label: options.aborting ? "Aborting\u2026" : "Abort",
			disabled: options.gate.busy || options.aborting,
			busy: options.aborting,
			title:
				busyTitle(options.gate) ??
				"Abort the stash apply and return the files it touched to the current commit",
			onClick: options.onAbort,
		},
	});
}
