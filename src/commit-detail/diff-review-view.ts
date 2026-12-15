import { Mount, type View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { renderCloseIcon, renderCommandErrorNotice } from "../components";
import type { CommandError, FileDiff } from "../ipc/bindings";
import type { prepareReviewFile, Review, ReviewWindow } from "./diff-review";
import { ObserveDiffViewport } from "./review-viewport";

export function renderReviewButton<Msg>(h: Html.H<Msg>, onClick: Msg) {
	return h.button
		.attr("type", "button")
		.class("shell-button", "shell-button-secondary")
		.on("click", onClick)
		.children("Review changes");
}

type ReviewDiff = FileDiff | { readonly diff: FileDiff };
type LoadedFile<D extends ReviewDiff> = ReturnType<typeof prepareReviewFile<D>>;

export function renderDiffReview<
	Msg,
	File extends { readonly path: string },
	D extends ReviewDiff,
>(
	h: Html.H<Msg>,
	options: {
		readonly review: Review;
		readonly title: string;
		readonly files: ReadonlyArray<File>;
		readonly keyOf: (file: File) => string;
		readonly anchorOf?: (file: File) => string;
		readonly results: Readonly<
			Record<
				string,
				| LoadedFile<D>
				| { readonly error: CommandError; readonly version: number }
			>
		>;
		readonly onClose: Msg;
		readonly onRetry: (file: File) => Msg;
		readonly onMeasure: (window: ReviewWindow) => Msg;
		readonly renderNotice?: (file: File) => View.Content<Msg> | undefined;
		readonly render: (
			file: File,
			data: LoadedFile<D>,
			top: number | undefined,
			collapsed: boolean,
		) => View.Content<Msg>;
	},
) {
	const { review } = options;
	const visible = new Map(
		review.window.files.map(({ key, top }) => [key, top]),
	);
	// Preserve the space under the reader while a changed entry reloads.
	const measuredHeights = new Map(
		review.window.files.map(({ key, anchor, height }) => [
			anchor ?? key,
			height,
		]),
	);
	const collapsed = new Set(review.collapsed);
	return h.div.class("diff-review").children(
		h.div.class("review-splitter").attrs({
			role: "separator",
			tabindex: "0",
			"aria-label": "Graph height",
			"aria-orientation": "horizontal",
			"aria-valuemin": "20",
			"aria-valuemax": "70",
			"aria-valuenow": "40",
			title: "Drag or use ↑ and ↓ to resize",
		}),
		h.div
			.class("diff-review-toolbar")
			.children(
				h.strong.children("Review"),
				h.span.children(options.title),
				h.button
					.attr("type", "button")
					.class("commit-detail-close")
					.attrs({ "aria-label": "Close review", title: "Close review (Esc)" })
					.on("click", options.onClose)
					.children(renderCloseIcon(h, 14)),
			),
		h.div
			.class("diff-viewport")
			.attrs({
				tabindex: "0",
				role: "region",
				"aria-label": "Unified diff",
				"data-review-loading": review.loadingKey === null ? undefined : "true",
			})
			.onMount(
				ObserveDiffViewport({
					jump: review.jump,
					revision: review.revision,
				}).pipe(Mount.map(options.onMeasure)),
			)
			.children(
				options.files.map((file) => {
					const key = options.keyOf(file);
					const anchor = options.anchorOf?.(file);
					const cached = options.results[key];
					const result =
						cached && "error" in cached && review.loadingKey === key
							? undefined
							: cached;
					const notice = options.renderNotice?.(file);
					const height =
						measuredHeights.get(anchor ?? key) ?? review.heights[key];
					const spacer =
						result === undefined &&
						notice === undefined &&
						height !== undefined;
					return h.div
						.key(anchor ?? key)
						.class("diff-review-file")
						.style(
							spacer
								? {
										height: `${height}px`,
										boxSizing: "border-box",
										overflow: "hidden",
									}
								: {},
						)
						.attrs({
							"data-review-key": key,
							"data-review-anchor": anchor,
							"data-review-path": file.path,
							"data-review-target": review.target === key ? "true" : undefined,
						})
						.children(
							notice ??
								(result === undefined
									? h.div
											.class("diff-review-placeholder")
											.attrs({ "aria-busy": "true" })
											.children(
												file.path,
												review.loadingKey === key ? " · Loading…" : "",
											)
									: "error" in result
										? renderCommandErrorNotice(h, {
												action: `Load diff for ${file.path}`,
												error: result.error,
												retry: {
													label: "Retry",
													onRetry: options.onRetry(file),
												},
											})
										: options.render(
												file,
												result,
												visible.get(key),
												collapsed.has(key),
											)),
						);
				}),
			),
	);
}
