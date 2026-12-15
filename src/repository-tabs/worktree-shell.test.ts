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
	return {
		...createInitialShellModel(),
		worktreeActivationRevision: 1,
		openingWorktree: {
			repositoryId: "repo-1",
			destination,
			path: "/wt-a",
			activationRevision: 1,
		},
	};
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

	it("settles only the activation that finished", () => {
		const model = modelOpening("canopy");
		expect(settleOpeningWorktree(model, 0)).toEqual(model.openingWorktree);
		expect(settleOpeningWorktree(model, 1)).toBeNull();
	});
});
