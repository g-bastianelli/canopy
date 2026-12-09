import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { Context, Effect, Layer, Option, Queue, Schema, Stream } from "effect";
import { UiSchema } from "effect/ui";

const STATUS_EVENT = "canopy://update-status";

export const UnavailableReason = Schema.Literals([
	"unconfigured",
	"notBundled",
	"readOnlyLocation",
]);
export type UnavailableReason = typeof UnavailableReason.Type;

export const UpdateStatus = UiSchema.TaggedEnum({
	Idle: {},
	Checking: { visible: Schema.Boolean },
	Available: {
		version: Schema.String,
		notes: Schema.NullOr(Schema.String),
	},
	UpToDate: { currentVersion: Schema.String },
	Unavailable: { reason: UnavailableReason },
	CheckFailed: { reason: Schema.String },
	Installing: {
		version: Schema.String,
		downloadedBytes: Schema.Finite,
		totalBytes: Schema.NullOr(Schema.Finite),
		hidden: Schema.Boolean,
	},
	Restarting: { version: Schema.String },
	InstallFailed: {
		version: Schema.String,
		reason: Schema.String,
		retry: Schema.Literals(["install", "check"]),
	},
});
export type UpdateStatus = typeof UpdateStatus.Type;

const decodeSnapshot = Schema.decodeUnknownOption(
	Schema.Struct({ revision: Schema.Finite, status: UpdateStatus }),
);

export interface AppUpdaterTransport {
	readonly invoke: (
		command: string,
		args?: Record<string, unknown>,
	) => Promise<unknown>;
	readonly listen: (
		event: string,
		handler: (payload: unknown) => void,
	) => Promise<() => void>;
}

export interface AppUpdaterService {
	readonly statusChanges: Stream.Stream<UpdateStatus>;
	readonly checkForUpdate: Effect.Effect<void>;
	readonly installUpdate: (version: string) => Effect.Effect<void>;
	readonly dismissUpdate: Effect.Effect<void>;
}

export function makeAppUpdater(
	transport: AppUpdaterTransport,
): AppUpdaterService {
	// Rust owns the status, so a failed call leaves nothing for the banner to show.
	function invoke(command: string, args?: Record<string, unknown>) {
		return Effect.tryPromise(() => transport.invoke(command, args)).pipe(
			Effect.catch((error) =>
				Effect.logWarning("Updater command failed", {
					command,
					cause: error.cause,
				}).pipe(Effect.as(undefined)),
			),
		);
	}

	const statusChanges = Stream.callback<UpdateStatus>(
		Effect.fnUntraced(function* (queue) {
			let revision = -1;
			const offer = (payload: unknown) => {
				const snapshot = decodeSnapshot(payload);
				if (Option.isSome(snapshot) && snapshot.value.revision > revision) {
					revision = snapshot.value.revision;
					Queue.offerUnsafe(queue, snapshot.value.status);
				}
			};
			yield* Effect.acquireRelease(
				Effect.tryPromise(() => transport.listen(STATUS_EVENT, offer)).pipe(
					Effect.catch((error) =>
						Effect.logWarning("Failed to subscribe to update status", {
							cause: error.cause,
						}).pipe(Effect.as(() => {})),
					),
				),
				(unlisten) => Effect.sync(() => unlisten()),
			);
			// Read after listening, so a change in between arrives as an event and
			// the revision drops whichever of the two is older.
			offer(yield* invoke("get_update_status"));
		}),
	);

	return {
		statusChanges,
		checkForUpdate: Effect.asVoid(invoke("check_for_update")),
		installUpdate: (version) =>
			Effect.asVoid(invoke("install_update", { version })),
		dismissUpdate: Effect.asVoid(invoke("dismiss_update")),
	};
}

export class AppUpdater extends Context.Service<
	AppUpdater,
	AppUpdaterService
>()("canopy/updater/AppUpdater") {
	static readonly layerTauri = Layer.succeed(
		AppUpdater,
		AppUpdater.of(
			makeAppUpdater({
				invoke: (command, args) => tauriInvoke(command, args),
				listen: (event, handler) =>
					tauriListen(event, (tauriEvent) => {
						handler(tauriEvent.payload);
					}),
			}),
		),
	);
}
