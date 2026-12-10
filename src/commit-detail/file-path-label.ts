import { View } from "effect/ui";
import type { Html } from "effect/ui/html";

function renderPathSegments<Msg>(
	h: Html.H<Msg>,
	path: string,
	keyPrefix: string,
): ReadonlyArray<View.Content<Msg>> {
	const slashIndex = path.lastIndexOf("/");
	if (slashIndex <= 0 || slashIndex >= path.length - 1) {
		return [
			h.span.key(`${keyPrefix}:name`).class("file-path-name").children(path),
		];
	}
	return [
		h.span
			.key(`${keyPrefix}:dir`)
			.class("file-path-dir")
			.children(path.slice(0, slashIndex)),
		h.span.key(`${keyPrefix}:sep`).class("file-path-sep").children("/"),
		h.span
			.key(`${keyPrefix}:name`)
			.class("file-path-name")
			.children(path.slice(slashIndex + 1)),
	];
}

export function renderSplitFilePath<Msg>(
	h: Html.H<Msg>,
	path: string,
	oldPath: string | null,
): ReadonlyArray<View.Content<Msg>> {
	if (oldPath !== null && oldPath !== path) {
		return [
			...renderPathSegments(h, oldPath, "old"),
			h.span.key("arrow").class("file-path-arrow").children(" \u2192 "),
			...renderPathSegments(h, path, "new"),
		];
	}
	return renderPathSegments(h, path, "cur");
}

export function renderDiffStatCounts<Msg>(
	h: Html.H<Msg>,
	additions: number | null,
	deletions: number | null,
): ReadonlyArray<View.Content<Msg>> {
	const showAdd = additions !== null && additions > 0;
	const showDel = deletions !== null && deletions > 0;
	return [
		showAdd
			? h.span.key("add").class("diff-stat-add").children(`+${additions}`)
			: View.text(""),
		showDel
			? h.span.key("del").class("diff-stat-del").children(`-${deletions}`)
			: View.text(""),
	];
}
