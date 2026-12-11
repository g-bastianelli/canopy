import { Schema } from "effect";
import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { OperationGate } from "../components";
import type { CommandError, PushMode, PushTarget } from "../ipc/bindings";
import {
	clearRepositorySyncMapEntry,
	PushRejectedDialog,
	PushRemoteDialog,
	PushRemoteOptionSchema,
	setRepositorySyncMapEntry,
} from "../sync";
import type { PendingSyncAction, SyncModelSlice } from "./sync-shell";

export const PushRemotePickerStateSchema = Schema.Struct({
	branch: Schema.String,
	branchIdentity: Schema.String,
	remotes: Schema.Array(PushRemoteOptionSchema),
	defaultRemoteIdentity: Schema.String,
});
export type PushRemotePickerState = typeof PushRemotePickerStateSchema.Type;

export const PushRejectedStateSchema = Schema.Struct({
	branch: Schema.String,
	branchIdentity: Schema.String,
	expectedLocalOid: Schema.String,
	remote: Schema.String,
	remoteIdentity: Schema.String,
	expectedPushEndpointIdentity: Schema.String,
	upstream: Schema.String,
	upstreamIdentity: Schema.NullOr(Schema.String),
	dstRefIdentity: Schema.String,
	expectedRemoteOid: Schema.String,
	ahead: Schema.Finite,
	behind: Schema.Finite,
	canPull: Schema.Boolean,
	canForceWithLease: Schema.Boolean,
	setUpstream: Schema.Boolean,
	output: Schema.String,
	command: Schema.NullOr(Schema.String),
});
export type PushRejectedState = typeof PushRejectedStateSchema.Type;

export function isPushTargetPushable(target: PushTarget | null): boolean {
	return (
		target?.kind === "upstream" ||
		target?.kind === "singleRemote" ||
		target?.kind === "multipleRemotes"
	);
}

export function planStartPush(
	slice: SyncModelSlice,
	gate: OperationGate,
	repositoryId: string,
) {
	if (gate.busy || repositoryId in slice.pendingSyncByRepository) {
		return null;
	}
	return {
		syncErrorsByRepository: clearRepositorySyncMapEntry(
			slice.syncErrorsByRepository,
			repositoryId,
		),
		divergentPullByRepository: clearRepositorySyncMapEntry(
			slice.divergentPullByRepository,
			repositoryId,
		),
		pushRemotePickerByRepository: clearRepositorySyncMapEntry(
			slice.pushRemotePickerByRepository,
			repositoryId,
		),
		pushRejectedByRepository: clearRepositorySyncMapEntry(
			slice.pushRejectedByRepository,
			repositoryId,
		),
		pendingSyncByRepository: setRepositorySyncMapEntry(
			slice.pendingSyncByRepository,
			repositoryId,
			"push" as const,
		),
	};
}

export function planOpenPushRemotePicker(
	slice: SyncModelSlice,
	gate: OperationGate,
	repositoryId: string,
	target: PushTarget | null,
) {
	if (
		gate.busy ||
		repositoryId in slice.pendingSyncByRepository ||
		target?.kind !== "multipleRemotes"
	) {
		return null;
	}
	return {
		syncErrorsByRepository: clearRepositorySyncMapEntry(
			slice.syncErrorsByRepository,
			repositoryId,
		),
		pushRejectedByRepository: clearRepositorySyncMapEntry(
			slice.pushRejectedByRepository,
			repositoryId,
		),
		pushRemotePickerByRepository: setRepositorySyncMapEntry(
			slice.pushRemotePickerByRepository,
			repositoryId,
			{
				branch: target.branch,
				branchIdentity: target.branchIdentity,
				remotes: target.remotes,
				defaultRemoteIdentity: target.defaultRemoteIdentity,
			},
		),
	};
}

export function applyPushSuccess(slice: SyncModelSlice, repositoryId: string) {
	return {
		syncErrorsByRepository: clearRepositorySyncMapEntry(
			slice.syncErrorsByRepository,
			repositoryId,
		),
		pushRemotePickerByRepository: clearRepositorySyncMapEntry(
			slice.pushRemotePickerByRepository,
			repositoryId,
		),
		pushRejectedByRepository: clearRepositorySyncMapEntry(
			slice.pushRejectedByRepository,
			repositoryId,
		),
		pendingSyncByRepository: clearRepositorySyncMapEntry(
			slice.pendingSyncByRepository,
			repositoryId,
		),
	};
}

export function applyPushFailure(
	slice: SyncModelSlice,
	repositoryId: string,
	mode: PushMode,
	error: CommandError,
) {
	const pendingSyncByRepository = clearRepositorySyncMapEntry(
		slice.pendingSyncByRepository,
		repositoryId,
	);
	if (error.failureClass.kind === "PushRejected") {
		const info = error.failureClass;
		return {
			pendingSyncByRepository,
			syncErrorsByRepository: clearRepositorySyncMapEntry(
				slice.syncErrorsByRepository,
				repositoryId,
			),
			pushRejectedByRepository: setRepositorySyncMapEntry(
				slice.pushRejectedByRepository,
				repositoryId,
				{
					branch: info.branch,
					branchIdentity: info.branchIdentity,
					expectedLocalOid: info.expectedLocalOid,
					remote: info.remote,
					remoteIdentity: info.remoteIdentity,
					expectedPushEndpointIdentity: info.expectedPushEndpointIdentity,
					upstream: info.upstream,
					upstreamIdentity: info.upstreamIdentity,
					dstRefIdentity: info.dstRefIdentity,
					expectedRemoteOid: info.expectedRemoteOid,
					ahead: info.ahead,
					behind: info.behind,
					canPull: info.canPull,
					canForceWithLease: info.canForceWithLease,
					setUpstream: info.setUpstream,
					output: error.output,
					command: error.command,
				},
			),
		};
	}
	return {
		pendingSyncByRepository,
		syncErrorsByRepository: setRepositorySyncMapEntry(
			slice.syncErrorsByRepository,
			repositoryId,
			{
				action:
					mode.kind === "forceWithLease"
						? ("Force push with lease" as const)
						: ("Push" as const),
				strategy: null,
				expectedBranchIdentity: null,
				expectedUpstreamIdentity: null,
				explicitTarget: null,
				pushMode: mode,
				error,
			},
		),
	};
}

export function renderActivePushRemoteDialog<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly repositoryId: string;
		readonly picker: PushRemotePickerState | null;
		readonly pendingAction: PendingSyncAction | null;
		readonly onConfirmRemote: (
			remoteIdentity: string,
			branchIdentity: string,
		) => Msg;
		readonly onClose: Msg;
	},
) {
	const picker = options.picker;
	if (picker === null) {
		return View.text("");
	}
	return PushRemoteDialog(h, {
		key: `push-remote-${options.repositoryId}-${picker.branchIdentity}-${picker.defaultRemoteIdentity}-${picker.remotes.map((r) => r.identity).join(",")}`,
		props: {
			repositoryId: options.repositoryId,
			branch: picker.branch,
			branchIdentity: picker.branchIdentity,
			remotes: picker.remotes,
			defaultRemoteIdentity: picker.defaultRemoteIdentity,
			pending: options.pendingAction !== null,
		},
		onEmit: {
			ConfirmedRemote: ({ remoteIdentity, branchIdentity }) =>
				options.onConfirmRemote(remoteIdentity, branchIdentity),
			Closed: () => options.onClose,
		},
	});
}

export function renderActivePushRejectedDialog<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly repositoryId: string;
		readonly rejected: PushRejectedState | null;
		readonly pendingAction: PendingSyncAction | null;
		readonly onRequestPull: (args: {
			readonly branchIdentity: string;
			readonly upstreamIdentity: string | null;
			readonly remoteIdentity: string;
			readonly dstRefIdentity: string;
			readonly setUpstream: boolean;
		}) => Msg;
		readonly onConfirmForceWithLease: (args: {
			readonly branchIdentity: string;
			readonly expectedLocalOid: string;
			readonly remoteIdentity: string;
			readonly expectedPushEndpointIdentity: string;
			readonly dstRefIdentity: string;
			readonly expectedRemoteOid: string;
			readonly setUpstream: boolean;
		}) => Msg;
		readonly onClose: Msg;
	},
) {
	const rejected = options.rejected;
	if (rejected === null) {
		return View.text("");
	}
	return PushRejectedDialog(h, {
		key: `push-rejected-${options.repositoryId}-${rejected.branchIdentity}-${rejected.expectedLocalOid}-${rejected.remoteIdentity}-${rejected.expectedPushEndpointIdentity}-${rejected.expectedRemoteOid}`,
		props: {
			repositoryId: options.repositoryId,
			branch: rejected.branch,
			branchIdentity: rejected.branchIdentity,
			expectedLocalOid: rejected.expectedLocalOid,
			remote: rejected.remote,
			remoteIdentity: rejected.remoteIdentity,
			expectedPushEndpointIdentity: rejected.expectedPushEndpointIdentity,
			upstream: rejected.upstream,
			upstreamIdentity: rejected.upstreamIdentity,
			dstRefIdentity: rejected.dstRefIdentity,
			expectedRemoteOid: rejected.expectedRemoteOid,
			ahead: rejected.ahead,
			behind: rejected.behind,
			canPull: rejected.canPull,
			canForceWithLease: rejected.canForceWithLease,
			setUpstream: rejected.setUpstream,
			output: rejected.output,
			command: rejected.command,
			pending: options.pendingAction !== null,
		},
		onEmit: {
			RequestedPull: (args) => options.onRequestPull(args),
			ConfirmedForceWithLease: (args) => options.onConfirmForceWithLease(args),
			Closed: () => options.onClose,
		},
	});
}
