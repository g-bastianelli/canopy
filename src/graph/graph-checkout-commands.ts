import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/ui";
import { BranchesIpc, CheckoutTargetSchema } from "../branches";
import type { CheckoutTarget } from "../ipc/bindings";
import { GraphViewMessage } from "./graph-view-model";

export class CheckoutBranch extends Command.Service<CheckoutBranch>()(
	"graph/CheckoutBranch",
	{
		args: {
			repositoryId: Schema.String,
			target: CheckoutTargetSchema,
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* BranchesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly target: CheckoutTarget;
			}) =>
				ipc.checkoutBranch(args.repositoryId, args.target).pipe(
					Effect.match({
						onSuccess: (result) =>
							GraphViewMessage.SucceededCheckoutBranch({
								target: args.target,
								result,
							}),
						onFailure: (error) =>
							GraphViewMessage.FailedCheckoutBranch({
								target: args.target,
								error,
							}),
					}),
				);
		}),
	);
}

export class StashAndSwitch extends Command.Service<StashAndSwitch>()(
	"graph/StashAndSwitch",
	{
		args: {
			repositoryId: Schema.String,
			target: CheckoutTargetSchema,
		},
		success: GraphViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const ipc = yield* BranchesIpc;
			return (args: {
				readonly repositoryId: string;
				readonly target: CheckoutTarget;
			}) =>
				ipc.stashAndSwitch(args.repositoryId, args.target).pipe(
					Effect.match({
						onSuccess: (result) =>
							GraphViewMessage.SucceededStashAndSwitch({
								target: args.target,
								result,
							}),
						onFailure: (error) =>
							GraphViewMessage.FailedStashAndSwitch({
								target: args.target,
								error,
							}),
					}),
				);
		}),
	);
}

export const graphCheckoutCommandLayers = Layer.mergeAll(
	CheckoutBranch.layer,
	StashAndSwitch.layer,
).pipe(Layer.provideMerge(BranchesIpc.layerTauri));
