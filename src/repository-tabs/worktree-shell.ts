import { Effect, Schema } from "effect";
import { Command } from "effect/ui";
import type { OpenWorktreeResult } from "../ipc/bindings";
import {
	describeMissingWorktree,
	describeUnresolvedWorktree,
	type WorktreeActivation,
	WorktreeIpc,
} from "../worktrees";
import {
	applyOpenTabUpdate,
	RepositoryShellMessage,
	type RepositoryShellModel,
} from "./repository-shell-model";

export class OpenWorktree extends Command.Service<OpenWorktree>()(
	"repository-tabs/OpenWorktree",
	{
		args: { repositoryId: Schema.String, worktreePath: Schema.String },
		success: RepositoryShellMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* WorktreeIpc;
			return (args: {
				readonly repositoryId: string;
				readonly worktreePath: string;
			}) =>
				ipc.openWorktree(args.repositoryId, args.worktreePath).pipe(
					Effect.match({
						onSuccess: (result) =>
							RepositoryShellMessage.SucceededOpenWorktree({
								result,
								worktreePath: args.worktreePath,
							}),
						onFailure: (error) =>
							RepositoryShellMessage.FailedOpenWorktree({
								error,
								worktreePath: args.worktreePath,
							}),
					}),
				);
		}),
	);
}

function assertNeverResult(value: never): never {
	throw new Error(`Unexpected open worktree result: ${JSON.stringify(value)}`);
}

function isWorktreeShellError(
	shellError: RepositoryShellModel["shellError"],
): boolean {
	return (
		shellError !== null &&
		(shellError.action === "Open worktree in Paradev" ||
			shellError.action === "Open worktree")
	);
}

export function planWorktreeActivation(
	model: RepositoryShellModel,
	repositoryId: string,
	worktree: WorktreeActivation,
): {
	readonly patch: Partial<RepositoryShellModel>;
	readonly command: ReturnType<typeof OpenWorktree.make> | null;
} | null {
	const clearStaleWorktreeError = isWorktreeShellError(model.shellError)
		? { shellError: null }
		: {};

	if (worktree.isMissing) {
		return {
			patch: {
				...clearStaleWorktreeError,
				worktreeNotice: describeMissingWorktree({
					name: worktree.name,
					path: worktree.path,
					reason: worktree.missingReason,
				}),
			},
			command: null,
		};
	}

	if (worktree.path === null) {
		return {
			patch: {
				...clearStaleWorktreeError,
				worktreeNotice: describeUnresolvedWorktree(worktree.name),
			},
			command: null,
		};
	}

	if (model.openingWorktreePath === worktree.path) {
		return null;
	}

	return {
		patch: {
			...clearStaleWorktreeError,
			openingWorktreePath: worktree.path,
			worktreeNotice: null,
		},
		command: OpenWorktree.make({
			repositoryId,
			worktreePath: worktree.path,
		}),
	};
}

export function applyWorktreeOpenResult(
	model: RepositoryShellModel,
	result: OpenWorktreeResult,
	worktreePath: string,
): {
	readonly patch: Partial<RepositoryShellModel>;
	readonly focusTargetTabId: string | null | undefined;
} {
	const nextOpeningPath =
		model.openingWorktreePath === worktreePath
			? null
			: model.openingWorktreePath;
	const clearStaleWorktreeError = isWorktreeShellError(model.shellError)
		? { shellError: null }
		: {};

	switch (result.kind) {
		case "openedInParadev": {
			return {
				patch: {
					...clearStaleWorktreeError,
					openingWorktreePath: nextOpeningPath,
					worktreeNotice: null,
				},
				focusTargetTabId: undefined,
			};
		}
		case "openedInCanopyTab": {
			const { patch, focusTargetTabId } = applyOpenTabUpdate(
				model,
				result.snapshot,
			);
			const errorPatch =
				result.paradevError !== null
					? {
							shellError: {
								action: "Open worktree in Paradev",
								error: result.paradevError,
							},
						}
					: clearStaleWorktreeError;
			return {
				patch: {
					...patch,
					...errorPatch,
					openingWorktreePath: nextOpeningPath,
					worktreeNotice: null,
				},
				focusTargetTabId,
			};
		}
		case "missing": {
			return {
				patch: {
					...clearStaleWorktreeError,
					openingWorktreePath: nextOpeningPath,
					worktreeNotice: describeMissingWorktree({
						name: result.name,
						path: result.path,
						reason: result.reason,
					}),
				},
				focusTargetTabId: undefined,
			};
		}
		default: {
			return assertNeverResult(result);
		}
	}
}
