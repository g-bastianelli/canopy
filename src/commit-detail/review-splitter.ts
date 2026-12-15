const storageKey = "canopy.graphHeightPercent";

function savedSplit() {
	try {
		const value = Number(globalThis.localStorage.getItem(storageKey));
		if (value >= 20 && value <= 70) return value;
	} catch {
		// The split still works when storage is disabled.
	}
	return 40;
}

export function attachReviewSplitter(
	viewport: HTMLElement,
	signal: AbortSignal,
) {
	const workbench = viewport.closest<HTMLElement>(".graph-workbench");
	const handle =
		viewport.parentElement?.querySelector<HTMLElement>(".review-splitter");
	if (!handle || !workbench) return;
	let split = savedSplit();
	const resize = (value: number) => {
		split = Math.max(20, Math.min(70, Math.round(value)));
		workbench.style.setProperty("--graph-height", `${split}%`);
		handle.setAttribute("aria-valuenow", String(split));
	};
	const save = () => {
		try {
			globalThis.localStorage.setItem(storageKey, String(split));
		} catch {
			// Persistence is optional.
		}
	};
	resize(split);
	handle.addEventListener(
		"pointerdown",
		(event) => {
			if (event.button !== 0) return;
			handle.setPointerCapture(event.pointerId);
		},
		{ signal },
	);
	handle.addEventListener(
		"pointermove",
		(event) => {
			if (!handle.hasPointerCapture(event.pointerId)) return;
			const box = workbench.getBoundingClientRect();
			resize(((event.clientY - box.top) * 100) / box.height);
		},
		{ signal },
	);
	handle.addEventListener("lostpointercapture", save, { signal });
	handle.addEventListener(
		"keydown",
		(event) => {
			switch (event.key) {
				case "ArrowUp":
					resize(split - 5);
					break;
				case "ArrowDown":
					resize(split + 5);
					break;
				case "Home":
					resize(20);
					break;
				case "End":
					resize(70);
					break;
				default:
					return;
			}
			event.preventDefault();
			save();
		},
		{ signal },
	);
}
