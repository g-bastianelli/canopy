import type { Html } from "effect/ui/html";

export function monitorIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("ref-pill-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "14",
			height: "14",
			fill: "none",
			stroke: "currentColor",
			"stroke-width": "1.5",
			"stroke-linecap": "round",
			role: "img",
			"aria-label": "Local branch",
		})
		.children(
			h.rect.attrs({ x: "1.5", y: "2", width: "13", height: "9", rx: "1.5" }),
			h.path.attr("d", "M8 11v3M5 14h6"),
		);
}

export function cloudIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("ref-pill-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "14",
			height: "14",
			fill: "currentColor",
			role: "img",
			"aria-label": "Remote branch",
		})
		.children(
			h.path.attr(
				"d",
				"M4.5 13a3.5 3.5 0 0 1-.4-7A4.5 4.5 0 0 1 12.8 6.5a3.25 3.25 0 0 1-.55 6.5z",
			),
		);
}

export function tagIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("ref-pill-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "11",
			height: "11",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M2.5 2.5h4.7l5.8 5.8-4.7 4.7-5.8-5.8V2.5Z",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linejoin": "round",
			}),
			h.circle.attrs({ cx: "5.5", cy: "5.5", r: "1", fill: "currentColor" }),
		);
}

export function detachedHeadIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("ref-pill-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "11",
			height: "11",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.circle.attrs({
				cx: "8",
				cy: "8",
				r: "4.5",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-dasharray": "2.4 1.8",
			}),
		);
}

export function stashIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("ref-pill-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "11",
			height: "11",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.rect.attrs({
				x: "2.5",
				y: "3",
				width: "11",
				height: "3",
				rx: "1",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.path.attrs({
				d: "M3.5 6v6.5a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V6M6.5 9h3",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
			}),
		);
}
