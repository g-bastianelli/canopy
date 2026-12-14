import type { Html } from "effect/ui/html";

export function menuIconCheckout<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("context-menu-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "13",
			height: "13",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M3 8h9M8.5 4.5 12 8l-3.5 3.5",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}

export function menuIconCreateBranch<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("context-menu-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "13",
			height: "13",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.circle.attrs({
				cx: "4.5",
				cy: "3.5",
				r: "1.6",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.circle.attrs({
				cx: "11.5",
				cy: "6",
				r: "1.6",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.circle.attrs({
				cx: "4.5",
				cy: "12.5",
				r: "1.6",
				stroke: "currentColor",
				"stroke-width": "1.3",
			}),
			h.path.attrs({
				d: "M4.5 5.1v5.8M11.5 7.6v.9a2 2 0 0 1-2 2h-5",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
			}),
		);
}

export function menuIconTrash<Msg>(h: Html.H<Msg>) {
	return h.svg
		.class("context-menu-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "13",
			height: "13",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M3 4.5h10M6.2 4.5V3.1a.6.6 0 0 1 .6-.6h2.4a.6.6 0 0 1 .6.6v1.4M4.8 4.5l.6 8.2a.8.8 0 0 0 .8.8h3.6a.8.8 0 0 0 .8-.8l.6-8.2",
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}

function menuIconStroke<Msg>(h: Html.H<Msg>, d: string) {
	return h.svg
		.class("context-menu-icon")
		.attrs({
			viewBox: "0 0 16 16",
			width: "13",
			height: "13",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d,
				stroke: "currentColor",
				"stroke-width": "1.3",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
			}),
		);
}

export function menuIconMerge<Msg>(h: Html.H<Msg>) {
	return menuIconStroke(h, "M4.5 2.5v11M11.5 2.5v2a4 4 0 0 1-4 4h-3");
}

export function menuIconRebase<Msg>(h: Html.H<Msg>) {
	return menuIconStroke(
		h,
		"M4.5 13.5v-11M4.5 6h4a3 3 0 0 1 3 3v4.5M9.5 11.5l2 2 2-2",
	);
}

export function menuIconCherryPick<Msg>(h: Html.H<Msg>) {
	return menuIconStroke(
		h,
		"M5 13.5a2 2 0 1 0 0-.01M11 13.5a2 2 0 1 0 0-.01M5 11.5c0-4 2-7 6-9M11 11.5c0-3-1-6-3-8",
	);
}
