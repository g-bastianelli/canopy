import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type {
	ConflictFileContent,
	ConflictSideLabels,
	ConflictWholeFileReason,
} from "../ipc/bindings";
import { ConflictViewMessage } from "./conflict-view-model";

function formatByteSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)} KiB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function resolveIncomingLabel(
	labels: ConflictSideLabels,
	overrideIncomingLabel: string | null,
): string {
	return overrideIncomingLabel !== null && overrideIncomingLabel.length > 0
		? overrideIncomingLabel
		: labels.incomingLabel;
}

function assertNeverReason(value: never): never {
	throw new Error(`Unexpected whole-file reason: ${JSON.stringify(value)}`);
}

function describeWholeFileReason(reason: ConflictWholeFileReason): {
	readonly title: string;
	readonly copy: string;
} {
	switch (reason) {
		case "binary": {
			return {
				title: "Binary file conflict",
				copy: "Binary files cannot be merged line by line. Choose which version to keep as a whole.",
			};
		}
		case "nonUtf8": {
			return {
				title: "Non-UTF-8 file conflict",
				copy: "This file contains bytes that are not valid UTF-8 for the three-pane text editor. Choose which version to keep as a whole so exact file bytes are preserved.",
			};
		}
		case "unsupportedFilter": {
			return {
				title: "Filtered file conflict",
				copy: "This file uses Git filter or ident attributes that require whole-file checkout. Choose which version to keep as a whole.",
			};
		}
		case "gitlink": {
			return {
				title: "Submodule conflict",
				copy: "This entry is a submodule pointer. Choose which commit reference to keep as a whole.",
			};
		}
		case "specialMode": {
			return {
				title: "Special entry conflict",
				copy: "One or both sides are symlinks or non-regular file entries. Choose which entry to keep as a whole.",
			};
		}
		case "tooLarge": {
			return {
				title: "Large file conflict",
				copy: "This file exceeds the line or byte limit for three-pane inline editing. Choose which version to keep as a whole.",
			};
		}
		default: {
			return assertNeverReason(reason);
		}
	}
}

function formatSideMeta(
	size: number | null,
	detail: string | null,
	isBinary: boolean,
): string {
	if (detail !== null) {
		return size !== null ? `${detail} · ${formatByteSize(size)}` : detail;
	}
	if (size !== null) {
		return isBinary
			? `Binary file · ${formatByteSize(size)}`
			: formatByteSize(size);
	}
	return "Present";
}

export function renderWholeFileConflictView(
	h: Html.H<ConflictViewMessage>,
	options: {
		readonly path: string;
		readonly labels: ConflictSideLabels;
		readonly overrideIncomingLabel: string | null;
		readonly content: Extract<
			ConflictFileContent,
			{ readonly kind: "wholeFile" | "deletedOnOneSide" }
		>;
		readonly pendingDeleteConfirmation: boolean;
		readonly busy: boolean;
	},
) {
	const incomingLabel = resolveIncomingLabel(
		options.labels,
		options.overrideIncomingLabel,
	);

	if (options.content.kind === "wholeFile") {
		const { title, copy } = describeWholeFileReason(options.content.reason);
		return h.section
			.class("conflict-whole-file")
			.attrs({ "aria-label": `${title} for ${options.path}` })
			.children(
				h.h3.class("conflict-whole-title").children(title),
				h.p.class("conflict-whole-copy").children(copy),
				h.div.class("conflict-whole-sides").children(
					h.div
						.class("conflict-whole-card", "conflict-whole-card-current")
						.children(
							h.span
								.class("conflict-whole-side-label")
								.children(options.labels.currentLabel),
							h.span
								.class("conflict-whole-meta")
								.children(
									formatSideMeta(
										options.content.currentSize,
										options.content.currentDetail,
										false,
									),
								),
							h.button
								.attr("type", "button")
								.class("shell-button", "shell-button-primary")
								.disabled(options.busy)
								.on("click", () =>
									ConflictViewMessage.ClickedWholeFileResolution({
										resolution: { kind: "keepCurrent" },
									}),
								)
								.children("Keep current"),
						),
					h.div
						.class("conflict-whole-card", "conflict-whole-card-incoming")
						.children(
							h.span.class("conflict-whole-side-label").children(incomingLabel),
							h.span
								.class("conflict-whole-meta")
								.children(
									formatSideMeta(
										options.content.incomingSize,
										options.content.incomingDetail,
										false,
									),
								),
							h.button
								.attr("type", "button")
								.class("shell-button", "shell-button-secondary")
								.disabled(options.busy)
								.on("click", () =>
									ConflictViewMessage.ClickedWholeFileResolution({
										resolution: { kind: "keepIncoming" },
									}),
								)
								.children("Keep incoming"),
						),
				),
			);
	}

	const {
		currentPresent,
		incomingPresent,
		currentIsBinary,
		incomingIsBinary,
		currentSize,
		incomingSize,
		currentDetail,
		incomingDetail,
	} = options.content;

	return h.section
		.class("conflict-whole-file")
		.attrs({ "aria-label": `Deleted file conflict for ${options.path}` })
		.children(
			h.h3.class("conflict-whole-title").children("File deleted on one side"),
			h.p
				.class("conflict-whole-copy")
				.children(
					"One side modified or kept this file while the other deleted it. Choose whether to keep an existing version or delete the file.",
				),
			h.div.class("conflict-whole-sides").children(
				h.div
					.class("conflict-whole-card", "conflict-whole-card-current")
					.children(
						h.span
							.class("conflict-whole-side-label")
							.children(options.labels.currentLabel),
						h.span
							.class("conflict-whole-meta")
							.children(
								currentPresent
									? formatSideMeta(currentSize, currentDetail, currentIsBinary)
									: "Deleted on this side",
							),
						currentPresent
							? h.button
									.attr("type", "button")
									.class("shell-button", "shell-button-primary")
									.disabled(options.busy)
									.on("click", () =>
										ConflictViewMessage.ClickedWholeFileResolution({
											resolution: { kind: "keepCurrent" },
										}),
									)
									.children("Keep current")
							: View.text(""),
					),
				h.div
					.class("conflict-whole-card", "conflict-whole-card-incoming")
					.children(
						h.span.class("conflict-whole-side-label").children(incomingLabel),
						h.span
							.class("conflict-whole-meta")
							.children(
								incomingPresent
									? formatSideMeta(
											incomingSize,
											incomingDetail,
											incomingIsBinary,
										)
									: "Deleted on this side",
							),
						incomingPresent
							? h.button
									.attr("type", "button")
									.class("shell-button", "shell-button-secondary")
									.disabled(options.busy)
									.on("click", () =>
										ConflictViewMessage.ClickedWholeFileResolution({
											resolution: { kind: "keepIncoming" },
										}),
									)
									.children("Keep incoming")
							: View.text(""),
					),
			),
			options.pendingDeleteConfirmation
				? h.div
						.class("conflict-delete-confirm")
						.attrs({
							role: "alertdialog",
							"aria-label": `Confirm deleting ${options.path}`,
						})
						.children(
							h.p
								.class("conflict-delete-confirm-copy")
								.children(
									`Delete \`${options.path}\` from the working tree and stage its removal? Any local edits in the working file will be lost.`,
								),
							h.div
								.class("conflict-delete-confirm-actions")
								.children(
									h.button
										.attr("type", "button")
										.class("shell-button", "shell-button-secondary")
										.disabled(options.busy)
										.on(
											"click",
											ConflictViewMessage.CancelledDeleteConfirmation(),
										)
										.children("Cancel"),
									h.button
										.attr("type", "button")
										.class("shell-button", "shell-button-danger")
										.disabled(options.busy)
										.on("click", ConflictViewMessage.ConfirmedDeleteFile())
										.children("Confirm delete"),
								),
						)
				: h.div
						.class("conflict-whole-delete-row")
						.children(
							h.button
								.attr("type", "button")
								.class("shell-button", "shell-button-danger")
								.disabled(options.busy)
								.on("click", ConflictViewMessage.RequestedDeleteConfirmation())
								.children("Delete file"),
						),
		);
}
