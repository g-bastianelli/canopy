import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/ui";
import { WorkingCopyIpc } from "./working-copy-ipc";
import {
	DiffLineRefSchema,
	WorkingCopySideSchema,
} from "./working-copy-ipc-schemas";
import {
	type DiscardTargetItem,
	DiscardTargetItemSchema,
	WorkingCopyPanelMessage,
} from "./working-copy-panel-model";

export class DiscardUnstagedChanges extends Command.Service<DiscardUnstagedChanges>()(
	"working-copy/DiscardUnstagedChanges",
	{
		args: {
			repositoryId: Schema.String,
			targets: Schema.Array(DiscardTargetItemSchema),
		},
		success: WorkingCopyPanelMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* WorkingCopyIpc;
			return (args: {
				readonly repositoryId: string;
				readonly targets: ReadonlyArray<DiscardTargetItem>;
			}) =>
				ipc
					.discardUnstagedChanges(
						args.repositoryId,
						args.targets.map((target) => ({
							pathBytes: [...target.pathBytes],
							kind: target.kind,
						})),
					)
					.pipe(
						Effect.match({
							onSuccess: (result) =>
								WorkingCopyPanelMessage.SucceededDiscard({ result }),
							onFailure: (error) =>
								WorkingCopyPanelMessage.FailedDiscard({ error }),
						}),
					);
		}),
	);
}

export class LoadWorkingCopyFileDiff extends Command.Service<LoadWorkingCopyFileDiff>()(
	"working-copy/LoadWorkingCopyFileDiff",
	{
		args: {
			repositoryId: Schema.String,
			entryKey: Schema.String,
			side: WorkingCopySideSchema,
			pathBytes: Schema.Array(Schema.Finite),
			oldPathBytes: Schema.NullOr(Schema.Array(Schema.Finite)),
			generation: Schema.Finite,
		},
		success: WorkingCopyPanelMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* WorkingCopyIpc;
			return (args: {
				readonly repositoryId: string;
				readonly entryKey: string;
				readonly side: "staged" | "unstaged";
				readonly pathBytes: ReadonlyArray<number>;
				readonly oldPathBytes: ReadonlyArray<number> | null;
				readonly generation: number;
			}) =>
				ipc
					.getWorkingCopyFileDiff(
						args.repositoryId,
						args.side,
						args.pathBytes,
						args.oldPathBytes,
					)
					.pipe(
						Effect.match({
							onSuccess: (diff) =>
								WorkingCopyPanelMessage.SucceededLoadFileDiff({
									entryKey: args.entryKey,
									diff,
									generation: args.generation,
								}),
							onFailure: (error) =>
								WorkingCopyPanelMessage.FailedLoadFileDiff({
									entryKey: args.entryKey,
									error,
									generation: args.generation,
								}),
						}),
					);
		}),
	);
}

export class StageWorkingCopyFile extends Command.Service<StageWorkingCopyFile>()(
	"working-copy/StageWorkingCopyFile",
	{
		args: {
			repositoryId: Schema.String,
			pathBytes: Schema.Array(Schema.Finite),
			oldPathBytes: Schema.NullOr(Schema.Array(Schema.Finite)),
		},
		success: WorkingCopyPanelMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* WorkingCopyIpc;
			return (args: {
				readonly repositoryId: string;
				readonly pathBytes: ReadonlyArray<number>;
				readonly oldPathBytes: ReadonlyArray<number> | null;
			}) =>
				ipc
					.stageFile(args.repositoryId, args.pathBytes, args.oldPathBytes)
					.pipe(
						Effect.match({
							onSuccess: () => WorkingCopyPanelMessage.SucceededStageFile(),
							onFailure: (error) =>
								WorkingCopyPanelMessage.FailedStageFile({ error }),
						}),
					);
		}),
	);
}

export class UnstageWorkingCopyFile extends Command.Service<UnstageWorkingCopyFile>()(
	"working-copy/UnstageWorkingCopyFile",
	{
		args: {
			repositoryId: Schema.String,
			pathBytes: Schema.Array(Schema.Finite),
			oldPathBytes: Schema.NullOr(Schema.Array(Schema.Finite)),
		},
		success: WorkingCopyPanelMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* WorkingCopyIpc;
			return (args: {
				readonly repositoryId: string;
				readonly pathBytes: ReadonlyArray<number>;
				readonly oldPathBytes: ReadonlyArray<number> | null;
			}) =>
				ipc
					.unstageFile(args.repositoryId, args.pathBytes, args.oldPathBytes)
					.pipe(
						Effect.match({
							onSuccess: () => WorkingCopyPanelMessage.SucceededUnstageFile(),
							onFailure: (error) =>
								WorkingCopyPanelMessage.FailedUnstageFile({ error }),
						}),
					);
		}),
	);
}

export class StageWorkingCopyLines extends Command.Service<StageWorkingCopyLines>()(
	"working-copy/StageWorkingCopyLines",
	{
		args: {
			repositoryId: Schema.String,
			pathBytes: Schema.Array(Schema.Finite),
			selectedLines: Schema.Array(DiffLineRefSchema),
			entryKey: Schema.String,
			expectedFingerprint: Schema.String,
		},
		success: WorkingCopyPanelMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* WorkingCopyIpc;
			return (args: {
				readonly repositoryId: string;
				readonly pathBytes: ReadonlyArray<number>;
				readonly selectedLines: ReadonlyArray<{
					readonly hunkIndex: number;
					readonly lineIndex: number;
				}>;
				readonly entryKey: string;
				readonly expectedFingerprint: string;
			}) =>
				ipc
					.stageLines(
						args.repositoryId,
						args.pathBytes,
						args.selectedLines,
						args.expectedFingerprint,
					)
					.pipe(
						Effect.match({
							onSuccess: () => WorkingCopyPanelMessage.SucceededStageLines(),
							onFailure: (error) =>
								WorkingCopyPanelMessage.FailedStageLines({
									entryKey: args.entryKey,
									expectedFingerprint: args.expectedFingerprint,
									error,
								}),
						}),
					);
		}),
	);
}

export class UnstageWorkingCopyLines extends Command.Service<UnstageWorkingCopyLines>()(
	"working-copy/UnstageWorkingCopyLines",
	{
		args: {
			repositoryId: Schema.String,
			pathBytes: Schema.Array(Schema.Finite),
			oldPathBytes: Schema.NullOr(Schema.Array(Schema.Finite)),
			selectedLines: Schema.Array(DiffLineRefSchema),
			entryKey: Schema.String,
			expectedFingerprint: Schema.String,
		},
		success: WorkingCopyPanelMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* WorkingCopyIpc;
			return (args: {
				readonly repositoryId: string;
				readonly pathBytes: ReadonlyArray<number>;
				readonly oldPathBytes: ReadonlyArray<number> | null;
				readonly selectedLines: ReadonlyArray<{
					readonly hunkIndex: number;
					readonly lineIndex: number;
				}>;
				readonly entryKey: string;
				readonly expectedFingerprint: string;
			}) =>
				ipc
					.unstageLines(
						args.repositoryId,
						args.pathBytes,
						args.oldPathBytes,
						args.selectedLines,
						args.expectedFingerprint,
					)
					.pipe(
						Effect.match({
							onSuccess: () => WorkingCopyPanelMessage.SucceededUnstageLines(),
							onFailure: (error) =>
								WorkingCopyPanelMessage.FailedUnstageLines({
									entryKey: args.entryKey,
									expectedFingerprint: args.expectedFingerprint,
									error,
								}),
						}),
					);
		}),
	);
}

export const workingCopyCommandLayers = Layer.mergeAll(
	DiscardUnstagedChanges.layer,
	LoadWorkingCopyFileDiff.layer,
	StageWorkingCopyFile.layer,
	UnstageWorkingCopyFile.layer,
	StageWorkingCopyLines.layer,
	UnstageWorkingCopyLines.layer,
).pipe(Layer.provideMerge(WorkingCopyIpc.layerTauri));
