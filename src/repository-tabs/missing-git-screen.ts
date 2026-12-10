import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import canopyLogo from "../../src-tauri/icons/canopy.svg";
import canopyWordmark from "../canopy-wordmark.svg";

export function brandLockup<Msg>(h: Html.H<Msg>) {
	return h.div
		.class("app-brand")
		.children(
			h.img
				.attr("src", canopyLogo)
				.attr("alt", "")
				.attr("width", "96")
				.attr("height", "96"),
			h.h1.children(
				h.img
					.attr("src", canopyWordmark)
					.attr("alt", "Canopy")
					.attr("width", "284")
					.attr("height", "82"),
			),
		);
}

export function warningIcon<Msg>(h: Html.H<Msg>, className: string) {
	return h.svg
		.class(className)
		.attrs({
			viewBox: "0 0 16 16",
			width: "16",
			height: "16",
			fill: "none",
			"aria-hidden": "true",
		})
		.children(
			h.path.attrs({
				d: "M8 2.2 14.2 13a.8.8 0 0 1-.7 1.2H2.5a.8.8 0 0 1-.7-1.2L8 2.2Z",
				stroke: "currentColor",
				"stroke-width": "1.4",
				"stroke-linejoin": "round",
			}),
			h.path.attrs({
				d: "M8 6.2v3.3M8 11.7v.2",
				stroke: "currentColor",
				"stroke-width": "1.5",
				"stroke-linecap": "round",
			}),
		);
}

export function renderMissingGitScreen<Msg>(h: Html.H<Msg>): View.Content<Msg> {
	return h.main.class("app-screen", "app-screen-centered").children(
		h.section
			.class("missing-git-panel")
			.attrs({ role: "alert" })
			.children(
				brandLockup(h),
				h.div
					.class("missing-git-card")
					.children(
						h.div
							.class("missing-git-heading")
							.children(
								warningIcon(h, "missing-git-icon"),
								h.h2("Git is required"),
							),
						h.p
							.class("missing-git-copy")
							.children(
								"Canopy runs git through your installed git CLI, and no working git executable answered ",
								h.code
									.class("missing-git-inline-code")
									.children("git --version"),
								" at startup.",
							),
						h.div
							.class("missing-git-steps")
							.children(
								h.p
									.class("missing-git-step-label")
									.children("Install Xcode Command Line Tools:"),
								h.pre
									.class("missing-git-command")
									.children("xcode-select --install"),
								h.p
									.class("missing-git-step-label")
									.children("Or install Git with Homebrew:"),
								h.pre.class("missing-git-command").children("brew install git"),
							),
						h.p
							.class("missing-git-footnote")
							.children("Relaunch Canopy after installing git."),
					),
			),
	);
}
