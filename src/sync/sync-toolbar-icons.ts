import type { Html } from "effect/ui/html";

export function fetchIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("sync-action-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "13",
			height: "13",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M13.2 7.5A5.2 5.2 0 0 0 4.3 4.3M2.8 8.5a5.2 5.2 0 0 0 8.9 3.2",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
			}),
			h.path.attrs({
				d: "M4.1 2.3v2.4h2.4M11.9 13.7v-2.4H9.5",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}

export function pullIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("sync-action-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "13",
			height: "13",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M8 2.5v8.8M4.6 8.2 8 11.6l3.4-3.4M3.2 13.5h9.6",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}

export function pushIcon<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("sync-action-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "13",
			height: "13",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M8 11.3V2.5M4.6 5.9 8 2.5l3.4 3.4M3.2 13.5h9.6",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}
