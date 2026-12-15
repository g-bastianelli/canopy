import { Effect, Queue, Schema, Stream } from "effect";
import { Component, Mount } from "effect/ui";
import type { ReviewWindow } from "./diff-review";
import { attachReviewSplitter } from "./review-splitter";

const prefetchMargin = 240;

// A smooth scroll uses a fixed pixel destination. Include the prefetch
// margin because a file loading just above the viewport can move the target.
export function hasStableJumpRange(
	from: number,
	to: number,
	viewportHeight: number,
	placeholders: Iterable<Pick<HTMLElement, "offsetTop" | "offsetHeight">>,
) {
	const start = Math.min(from, to) - prefetchMargin;
	const end = Math.max(from, to) + viewportHeight + prefetchMargin;
	for (const item of placeholders) {
		if (item.offsetTop > end) break;
		if (item.offsetTop + item.offsetHeight >= start) return false;
	}
	return true;
}

// Reveal the row after the sidebar has rendered the new selection.
export const RevealReviewFile = Mount.make(
	"RevealReviewFile",
	{},
	(node: HTMLButtonElement) =>
		Effect.sync(() => {
			node.scrollIntoView({ block: "nearest", inline: "nearest" });
			return Component.noop;
		}),
);

export const ObserveDiffViewport = Mount.makeStream(
	"ObserveDiffViewport",
	{ args: { jump: Schema.Finite, revision: Schema.Finite } },
	(node: HTMLElement, initial, changes) =>
		Stream.callback<ReviewWindow>(
			Effect.fnUntraced(function* (queue) {
				let anchor: { element: HTMLElement; offset: number } | undefined;
				let following: Element | null = null;
				let lastTop = -Infinity;
				let lastJump = 0;
				const measure = () => {
					const height = node.clientHeight;
					if (!height) return;
					const files = [];
					const top = node.scrollTop;
					anchor = undefined;
					for (const element of node.children) {
						if (!(element instanceof HTMLElement)) continue;
						const offset = element.offsetTop - top;
						if (offset > height + prefetchMargin) break;
						const key = element.dataset["reviewKey"];
						if (
							key === undefined ||
							offset + element.offsetHeight < -prefetchMargin
						)
							continue;
						if (offset <= 1) anchor = { element, offset };
						files.push({
							key,
							anchor: element.dataset["reviewAnchor"] ?? key,
							top: Math.max(0, -offset),
							height: element.getBoundingClientRect().height,
						});
					}
					following = anchor?.element.nextElementSibling ?? null;
					const activeKey = anchor?.element.dataset["reviewKey"];
					lastTop = top;
					Queue.offerUnsafe(queue, {
						files,
						height,
						activeKey: activeKey ?? null,
					});
				};
				const layout = (jump: number) => {
					if (jump !== lastJump) {
						const target = node.querySelector<HTMLElement>(
							"[data-review-target]",
						);
						const top = target?.offsetTop ?? 0;
						const nearby =
							lastJump > 0 &&
							Math.abs(node.scrollTop - top) < node.clientHeight * 2;
						const smooth =
							nearby &&
							!globalThis.matchMedia("(prefers-reduced-motion: reduce)")
								.matches &&
							!node.hasAttribute("data-review-loading") &&
							hasStableJumpRange(
								node.scrollTop,
								top,
								node.clientHeight,
								node.querySelectorAll<HTMLElement>(".diff-review-placeholder"),
							);
						node.scrollTo({ top, behavior: smooth ? "smooth" : "instant" });
						lastJump = jump;
						node.focus({ preventScroll: true });
					} else if (anchor?.element.isConnected) {
						// A placeholder above the reader can grow by thousands of lines.
						const { element, offset } = anchor;
						const collapsed = element.querySelector(
							'.diff-file-toggle[aria-expanded="false"]',
						);
						const top =
							element.offsetTop -
							(collapsed || -offset >= element.offsetHeight ? 0 : offset);
						if (Math.abs(node.scrollTop - top) > 1) node.scrollTop = top;
					} else if (
						following instanceof HTMLElement &&
						following.isConnected
					) {
						// When the whole file moves to the other side, continue with its successor.
						node.scrollTop = following.offsetTop;
					}
					measure();
				};
				yield* Effect.acquireRelease(
					Effect.sync(() => {
						const controller = new AbortController();
						attachReviewSplitter(node, controller.signal);
						const resize = new ResizeObserver(measure);
						resize.observe(node);
						node.addEventListener(
							"scroll",
							() => {
								const top = node.scrollTop;
								const next = anchor?.element.nextElementSibling;
								if (
									Math.abs(top - lastTop) >= 80 ||
									!anchor ||
									top < anchor.element.offsetTop ||
									(next instanceof HTMLElement && top >= next.offsetTop)
								)
									measure();
								else anchor.offset = anchor.element.offsetTop - top;
							},
							{ signal: controller.signal },
						);
						return { controller, resize };
					}),
					({ controller, resize }) =>
						Effect.sync(() => {
							resize.disconnect();
							controller.abort();
						}),
				);
				layout(initial.jump);
				yield* Stream.runForEach(changes, (args) =>
					Effect.sync(() => {
						layout(args.jump);
					}),
				).pipe(Effect.forkScoped);
			}),
		),
);
