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
			case "upstream": {
				return dispatchPush($, repositoryId, {
					kind: "default",
					expectedBranchIdentity: target.branchIdentity,
					expectedUpstreamIdentity: target.upstreamIdentity,
					expectedRemoteIdentity: null,
				});
			}
			case "singleRemote": {
				return dispatchPush($, repositoryId, {
					kind: "default",
					expectedBranchIdentity: target.branchIdentity,
					expectedUpstreamIdentity: null,
					expectedRemoteIdentity: target.remoteIdentity,
				});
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
	RetriedPush: (
		$: RepositoryShellUpdateCtx,
		{
			repositoryId,
			mode,
		}: {
			readonly repositoryId: string;
			readonly mode: PushMode;
		},
	) => dispatchPush($, repositoryId, mode),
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
		{
			repositoryId,
			branchIdentity,
			upstreamIdentity,
			remoteIdentity,
			dstRefIdentity,
			setUpstream,
		}: {
			readonly repositoryId: string;
			readonly branchIdentity: string;
			readonly upstreamIdentity: string | null;
			readonly remoteIdentity: string;
			readonly dstRefIdentity: string;
			readonly setUpstream: boolean;
		},
	) =>
		dispatchPull(
			$,
			repositoryId,
			"default",
			branchIdentity,
			setUpstream ? null : upstreamIdentity,
			setUpstream ? { remoteIdentity, mergeIdentity: dstRefIdentity } : null,
		),
	ConfirmedForcePushWithLease: (
		$: RepositoryShellUpdateCtx,
		{
			repositoryId,
			branchIdentity,
			expectedLocalOid,
			remoteIdentity,
			expectedPushEndpointIdentity,
			dstRefIdentity,
			expectedRemoteOid,
			setUpstream,
		}: {
			readonly repositoryId: string;
			readonly branchIdentity: string;
			readonly expectedLocalOid: string;
			readonly remoteIdentity: string;
			readonly expectedPushEndpointIdentity: string;
			readonly dstRefIdentity: string;
			readonly expectedRemoteOid: string;
			readonly setUpstream: boolean;
		},
	) =>
		dispatchPush($, repositoryId, {
			kind: "forceWithLease",
			expectedBranchIdentity: branchIdentity,
			expectedLocalOid,
			remoteIdentity,
			expectedPushEndpointIdentity,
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
			onRequestPull: ({
				branchIdentity,
				upstreamIdentity,
				remoteIdentity,
				dstRefIdentity,
				setUpstream,
			}) =>
				RepositoryShellMessage.RequestedPullAfterPushRejected({
					repositoryId: activeRepoId,
					branchIdentity,
					upstreamIdentity,
					remoteIdentity,
					dstRefIdentity,
					setUpstream,
				}),
			onConfirmForceWithLease: ({
				branchIdentity,
				expectedLocalOid,
				remoteIdentity,
				expectedPushEndpointIdentity,
				dstRefIdentity,
				expectedRemoteOid,
				setUpstream,
			}) =>
				RepositoryShellMessage.ConfirmedForcePushWithLease({
					repositoryId: activeRepoId,
					branchIdentity,
					expectedLocalOid,
					remoteIdentity,
					expectedPushEndpointIdentity,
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
