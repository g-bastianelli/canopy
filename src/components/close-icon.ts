import type { Html } from "effect/ui/html";

export function renderCloseIcon<Msg>(h: Html.H<Msg>, size = 14) {
	return h.svg
		.attrs({
			viewBox: "0 0 16 16",
			width: String(size),
			height: String(size),
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M4 4l8 8M12 4l-8 8",
				stroke: "currentColor",
				"stroke-width": "1.6",
				"stroke-linecap": "round",
			}),
		);
}
