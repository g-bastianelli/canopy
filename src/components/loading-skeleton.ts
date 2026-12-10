import type { Html } from "effect/ui/html";

/**
 * Shared flat pine loading status + skeleton bars (DESIGN.md / operate.md).
 */
export function renderLoadingSkeleton<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly className: string;
		readonly statusText: string;
		readonly barWidths: ReadonlyArray<number>;
		readonly labelClassName?: string;
	},
) {
	return h.div.class(options.className).children(
		h.span
			.class(options.labelClassName ?? "loading-status-text")
			.attrs({ role: "status", "aria-live": "polite" })
			.children(options.statusText),
		h.div
			.class("loading-skeleton-stack")
			.attr("aria-hidden", "true")
			.children(
				options.barWidths.map((width, index) =>
					h.div
						.key(`sk-${index}`)
						.class("loading-skeleton-bar")
						.style({ width: `${width}%` })
						.children(""),
				),
			),
	);
}
