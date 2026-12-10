import { Effect, Queue, Schema, Stream } from "effect";
import { Mount } from "effect/ui";
import { markGraphFirstPaint } from "./graph-timing";

export const ObserveViewportHeight = Mount.makeStream(
	"ObserveViewportHeight",
	{
		args: {
			repositoryId: Schema.String,
			ready: Schema.Boolean,
			keyboardScrollTop: Schema.Finite,
			keyboardScrollRevision: Schema.Finite,
		},
	},
	(node: HTMLElement, initialArgs, changes) =>
		Stream.callback<number>(
			Effect.fnUntraced(function* (queue) {
				let painted = false;
				let appliedScrollRevision = initialArgs.keyboardScrollRevision;
				const schedulePaintMark = (repositoryId: string, ready: boolean) => {
					if (painted || !ready) return;
					painted = true;
					if (typeof globalThis.requestAnimationFrame === "function") {
						globalThis.requestAnimationFrame(() => {
							globalThis.requestAnimationFrame(() => {
								markGraphFirstPaint(repositoryId);
							});
						});
					} else {
						markGraphFirstPaint(repositoryId);
					}
				};

				const emitHeight = () => {
					if (typeof node.clientHeight === "number" && node.clientHeight > 0) {
						Queue.offerUnsafe(queue, node.clientHeight);
					}
				};

				emitHeight();
				schedulePaintMark(initialArgs.repositoryId, initialArgs.ready);

				if (typeof globalThis.ResizeObserver === "function") {
					yield* Effect.acquireRelease(
						Effect.sync(() => {
							const observer = new globalThis.ResizeObserver(() => {
								emitHeight();
							});
							observer.observe(node);
							return observer;
						}),
						(observer) => Effect.sync(() => observer.disconnect()),
					);
				}

				yield* Stream.runForEach(changes, (args) =>
					Effect.sync(() => {
						emitHeight();
						schedulePaintMark(args.repositoryId, args.ready);
						if (args.keyboardScrollRevision !== appliedScrollRevision) {
							appliedScrollRevision = args.keyboardScrollRevision;
							node.scrollTop = args.keyboardScrollTop;
						}
					}),
				).pipe(Effect.forkScoped);
			}),
		),
);
