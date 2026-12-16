import { describe, expect, it } from "vitest";
import type { WorktreeActivation } from "../worktrees";
import { createInitialShellModel } from "./repository-shell-model";
import {
	planWorktreeActivation,
	settleOpeningWorktree,
} from "./worktree-shell";

function activation(
	destination: WorktreeActivation["destination"],
	path: string,
): WorktreeActivation {
	return {
		destination,
		name: path,
		path,
		isMissing: false,
		missingReason: null,
	};
}

function modelOpening(destination: WorktreeActivation["destination"]) {
	const model = createInitialShellModel();
	const plan = planWorktreeActivation(
		model,
		"repo-1",
		activation(destination, "/wt-a"),
	);
	return { ...model, ...plan?.patch };
}

describe("planWorktreeActivation", () => {
	it("switches in Canopy while Paradev is still opening the same worktree", () => {
		const model = modelOpening("paradev");
		const planned = planWorktreeActivation(
			model,
			"repo-1",
			activation("canopy", "/wt-a"),
		);
		expect(planned?.command?.args).toMatchObject({
			destination: "canopy",
			activationRevision: 2,
		});
		expect(
			planWorktreeActivation(model, "repo-1", activation("paradev", "/wt-a")),
		).toBeNull();
	});

	it("ignores every activation until a Canopy switch has replaced the session", () => {
		for (const destination of ["canopy", "paradev"] as const) {
			expect(
				planWorktreeActivation(
					modelOpening("canopy"),
					"repo-1",
					activation(destination, "/wt-b"),
				),
			).toBeNull();
		}
		expect(
			planWorktreeActivation(
				modelOpening("canopy"),
				"repo-2",
				activation("paradev", "/wt-b"),
			)?.command?.args,
		).toMatchObject({ repositoryId: "repo-2" });
	});

	it("keeps a Canopy switch pending across a Paradev activation in another tab", () => {
		const first = modelOpening("canopy");
		const other = planWorktreeActivation(
			first,
			"repo-2",
			activation("paradev", "/wt-b"),
		);
		const both = { ...first, ...other?.patch };
		const retry = activation("canopy", "/wt-c");
		expect(planWorktreeActivation(both, "repo-1", retry)).toBeNull();
		const afterParadev = {
			...both,
			openingWorktreeByRepository: settleOpeningWorktree(both, 2),
		};
		expect(planWorktreeActivation(afterParadev, "repo-1", retry)).toBeNull();
		const afterCanopy = {
			...both,
			openingWorktreeByRepository: settleOpeningWorktree(both, 1),
		};
		expect(
			planWorktreeActivation(afterCanopy, "repo-1", retry)?.command,
		).toBeDefined();
		expect(
			planWorktreeActivation(
				afterCanopy,
				"repo-2",
				activation("paradev", "/wt-b"),
			),
		).toBeNull();
	});
});
