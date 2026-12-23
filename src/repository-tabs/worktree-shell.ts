import { Effect, Schema } from "effect";
import { Command } from "effect/ui";
import type { OpenWorktreeResult } from "../ipc/bindings";
import {
	describeMissingWorktree,
	describeUnresolvedWorktree,
	type WorktreeActivation,
	WorktreeDestinationSchema,
	WorktreeIpc,
} from "../worktrees";
import {
	RepositoryShellMessage,
	type RepositoryShellModel,
} from "./repository-shell-model";
import { RepositoryTabsIpc } from "./tabs-ipc";
import { applyOpenTabUpdate } from "./tab-snapshot-updates";

export class OpenWorktree extends Command.Service<OpenWorktree>()(
	"repository-tabs/OpenWorktree",
	{
		args: {
			destination: WorktreeDestinationSchema,
			repositoryId: Schema.String,
			worktreePath: Schema.String,
			activationRevision: Schema.Finite,
		},
		success: RepositoryShellMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* WorktreeIpc;
			const tabs = yield* RepositoryTabsIpc;
			return (args: {
				readonly repositoryId: string;
				readonly worktreePath: string;
				readonly destination: WorktreeActivation["destination"];
				readonly activationRevision: number;
			}) =>
				ipc
					.openWorktree(
						args.repositoryId,
						args.worktreePath,
						args.destination,
						tabs.selectionSession,
					)
					.pipe(
						Effect.match({
							onSuccess: (result) =>
								RepositoryShellMessage.SucceededOpenWorktree({
									result,
									activationRevision: args.activationRevision,
								}),
							onFailure: (error) =>
								RepositoryShellMessage.FailedOpenWorktree({
									error,
									destination: args.destination,
									activationRevision: args.activationRevision,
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
	return shellError?.action === "Open worktree";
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
	const nextRevision = model.worktreeActivationRevision + 1;

	if (worktree.isMissing) {
		return {
			patch: {
				...clearStaleWorktreeError,
				worktreeActivationRevision: nextRevision,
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
				worktreeActivationRevision: nextRevision,
				worktreeNotice: describeUnresolvedWorktree(worktree.name),
			},
			command: null,
		};
	}

	// A Canopy switch closes the source session, so nothing else can start from it.
	const opening = model.openingWorktreeByRepository[repositoryId];
	if (
		opening !== undefined &&
		(opening.destination === "canopy" ||
			(worktree.destination === "paradev" && opening.path === worktree.path))
	) {
		return null;
	}

	return {
		patch: {
			...clearStaleWorktreeError,
			worktreeActivationRevision: nextRevision,
			openingWorktreeByRepository: {
				...model.openingWorktreeByRepository,
				[repositoryId]: {
					destination: worktree.destination,
					path: worktree.path,
					activationRevision: nextRevision,
				},
			},
			worktreeNotice: null,
		},
		command: OpenWorktree.make({
			destination: worktree.destination,
			repositoryId,
			worktreePath: worktree.path,
			activationRevision: nextRevision,
		}),
	};
}

export function settleOpeningWorktree(
	model: RepositoryShellModel,
	activationRevision: number,
): RepositoryShellModel["openingWorktreeByRepository"] {
	return Object.fromEntries(
		Object.entries(model.openingWorktreeByRepository).filter(
			([, opening]) => opening.activationRevision !== activationRevision,
		),
	);
}

export function applyWorktreeOpenResult(
	model: RepositoryShellModel,
	result: OpenWorktreeResult,
	activationRevision: number,
): {
	readonly patch: Partial<RepositoryShellModel>;
	readonly focusTargetTabId: string | null | undefined;
} {
	const openingWorktreeByRepository = settleOpeningWorktree(
		model,
		activationRevision,
	);
	const ownsFeedback = activationRevision === model.worktreeActivationRevision;
	const clearStaleWorktreeError =
		ownsFeedback && isWorktreeShellError(model.shellError)
			? { shellError: null }
			: {};

	switch (result.kind) {
		case "openedInParadev": {
			return {
				patch: {
					...clearStaleWorktreeError,
					openingWorktreeByRepository,
					...(ownsFeedback ? { worktreeNotice: null } : {}),
				},
				focusTargetTabId: undefined,
			};
		}
		case "openedInCanopyTab": {
			const { patch, focusTargetTabId } = applyOpenTabUpdate(
				model,
				result.snapshot,
			);
			return {
				patch: {
					...patch,
					...clearStaleWorktreeError,
					openingWorktreeByRepository,
					...(ownsFeedback ? { worktreeNotice: null } : {}),
				},
				focusTargetTabId,
			};
		}
		case "missing": {
			return {
				patch: {
					...clearStaleWorktreeError,
					openingWorktreeByRepository,
					...(ownsFeedback
						? {
								worktreeNotice: describeMissingWorktree({
									name: result.name,
									path: result.path,
									reason: result.reason,
								}),
							}
						: {}),
				},
				focusTargetTabId: undefined,
			};
		}
		default: {
			return assertNeverResult(result);
		}
	}
}
