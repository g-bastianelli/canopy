import { Command, type Component } from "effect/ui";
import type { Html } from "effect/ui/html";
import { type OperationStateKey, readOperationGate } from "../components";
import type { PushMode } from "../ipc/bindings";
import {
	clearRepositorySyncMapEntry,
	PushCurrentBranch,
	readRepositorySyncState,
	type SyncStateKey,
} from "../sync";
import {
	applyPushFailure,
	applyPushSuccess,
	planOpenPushRemotePicker,
	planStartPush,
	renderActivePushRejectedDialog,
	renderActivePushRemoteDialog,
} from "./push-shell";
import {
	RepositoryShellMessage,
	type RepositoryShellModel,
} from "./repository-shell-model";
import { dispatchPull } from "./repository-shell-sync";

type RepositoryShellUpdateCtx = Component.Update<
	RepositoryShellModel,
	RepositoryShellMessage,
	never,
	{},
	{},
	RepositoryShellMessage,
	{
		readonly operations: typeof OperationStateKey;
		readonly sync: typeof SyncStateKey;
	}
>;

function assertNeverPushTarget(value: never): never {
	throw new Error(`Unexpected push target: ${JSON.stringify(value)}`);
}

function dispatchPush(
	$: RepositoryShellUpdateCtx,
	repositoryId: string,
	mode: PushMode,
) {
	const patch = planStartPush(
		$.model,
		readOperationGate($.reads.operations, repositoryId),
		repositoryId,
	);
	if (patch === null) {
		return $.model;
	}
	return $.evolve(patch).run(
		PushCurrentBranch.make({
			repositoryId,
			mode,
		}).pipe(
			Command.match({
				onSuccess: () => RepositoryShellMessage.SucceededPush({ repositoryId }),
				onFailure: (error) =>
					RepositoryShellMessage.FailedPush({
						repositoryId,
						mode,
						error,
					}),
			}),
		),
	);
}

export const pushUpdateHandlers = {
	ClickedPush: (
		$: RepositoryShellUpdateCtx,
		{ repositoryId }: { readonly repositoryId: string },
	) => {
		const target = readRepositorySyncState(
			$.reads.sync,
			repositoryId,
		).pushTarget;
		const gate = readOperationGate($.reads.operations, repositoryId);
		if (target === null) {
			return $.model;
		}
		switch (target.kind) {
			case "upstream":
			case "singleRemote": {
				return dispatchPush($, repositoryId, { kind: "default" });
			}
			case "multipleRemotes": {
				const pickerPatch = planOpenPushRemotePicker(
					$.model,
					gate,
					repositoryId,
					target,
				);
				return pickerPatch === null ? $.model : $.evolve(pickerPatch);
			}
			case "noRemote":
			case "detached":
			case "unborn":
			case "unavailable": {
				return $.model;
			}
			default: {
				return assertNeverPushTarget(target);
			}
		}
	},
	ConfirmedPushRemote: (
		$: RepositoryShellUpdateCtx,
		{
			repositoryId,
			remoteIdentity,
			branchIdentity,
		}: {
			readonly repositoryId: string;
			readonly remoteIdentity: string;
			readonly branchIdentity: string;
		},
	) =>
		dispatchPush($, repositoryId, {
			kind: "setUpstream",
			remoteIdentity,
			expectedBranchIdentity: branchIdentity,
		}),
	ClosedPushRemoteDialog: (
		$: RepositoryShellUpdateCtx,
		{ repositoryId }: { readonly repositoryId: string },
	) =>
		$.evolve({
			pushRemotePickerByRepository: clearRepositorySyncMapEntry(
				$.model.pushRemotePickerByRepository,
				repositoryId,
			),
		}),
	RequestedPullAfterPushRejected: (
		$: RepositoryShellUpdateCtx,
		{ repositoryId }: { readonly repositoryId: string },
	) => dispatchPull($, repositoryId, "default"),
	ConfirmedForcePushWithLease: (
		$: RepositoryShellUpdateCtx,
		{
			repositoryId,
			branchIdentity,
			remoteIdentity,
			dstRefIdentity,
			expectedRemoteOid,
			setUpstream,
		}: {
			readonly repositoryId: string;
			readonly branchIdentity: string;
			readonly remoteIdentity: string;
			readonly dstRefIdentity: string;
			readonly expectedRemoteOid: string;
			readonly setUpstream: boolean;
		},
	) =>
		dispatchPush($, repositoryId, {
			kind: "forceWithLease",
			expectedBranchIdentity: branchIdentity,
			remoteIdentity,
			dstRefIdentity,
			expectedRemoteOid,
			setUpstream,
		}),
	ClosedPushRejectedDialog: (
		$: RepositoryShellUpdateCtx,
		{ repositoryId }: { readonly repositoryId: string },
	) =>
		$.evolve({
			pushRejectedByRepository: clearRepositorySyncMapEntry(
				$.model.pushRejectedByRepository,
				repositoryId,
			),
		}),
	SucceededPush: (
		$: RepositoryShellUpdateCtx,
		{ repositoryId }: { readonly repositoryId: string },
	) => $.evolve(applyPushSuccess($.model, repositoryId)),
	FailedPush: (
		$: RepositoryShellUpdateCtx,
		{
			repositoryId,
			mode,
			error,
		}: {
			readonly repositoryId: string;
			readonly mode: PushMode;
			readonly error: Parameters<typeof applyPushFailure>[3];
		},
	) => $.evolve(applyPushFailure($.model, repositoryId, mode, error)),
};

export function renderShellPushDialogs(
	h: Html.H<RepositoryShellMessage>,
	model: RepositoryShellModel,
	activeRepoId: string | null,
) {
	if (activeRepoId === null) {
		return [];
	}
	const pendingAction = model.pendingSyncByRepository[activeRepoId] ?? null;
	return [
		renderActivePushRemoteDialog(h, {
			repositoryId: activeRepoId,
			picker: model.pushRemotePickerByRepository[activeRepoId] ?? null,
			pendingAction,
			onConfirmRemote: (remoteIdentity, branchIdentity) =>
				RepositoryShellMessage.ConfirmedPushRemote({
					repositoryId: activeRepoId,
					remoteIdentity,
					branchIdentity,
				}),
			onClose: RepositoryShellMessage.ClosedPushRemoteDialog({
				repositoryId: activeRepoId,
			}),
		}),
		renderActivePushRejectedDialog(h, {
			repositoryId: activeRepoId,
			rejected: model.pushRejectedByRepository[activeRepoId] ?? null,
			pendingAction,
			onRequestPull: RepositoryShellMessage.RequestedPullAfterPushRejected({
				repositoryId: activeRepoId,
			}),
			onConfirmForceWithLease: ({
				branchIdentity,
				remoteIdentity,
				dstRefIdentity,
				expectedRemoteOid,
				setUpstream,
			}) =>
				RepositoryShellMessage.ConfirmedForcePushWithLease({
					repositoryId: activeRepoId,
					branchIdentity,
					remoteIdentity,
					dstRefIdentity,
					expectedRemoteOid,
					setUpstream,
				}),
			onClose: RepositoryShellMessage.ClosedPushRejectedDialog({
				repositoryId: activeRepoId,
			}),
		}),
	];
}
