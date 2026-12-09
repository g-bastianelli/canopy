import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import {
	Context,
	Effect,
	Layer,
	Option,
	Predicate,
	Queue,
	Schema,
	Stream,
} from "effect";
import { UiSchema } from "effect/ui";

const MENU_CHECK_EVENT = "canopy://menu-check-for-updates";
const DOWNLOAD_PROGRESS_EVENT = "canopy://update-download-progress";
const INSTALL_FINISHED_EVENT = "canopy://update-install-finished";

export const UnavailableReason = Schema.Literals([
	"unconfigured",
	"notBundled",
	"readOnlyLocation",
]);
export type UnavailableReason = typeof UnavailableReason.Type;

export const UpdateCheckOutcome = UiSchema.TaggedEnum({
	Available: {
		version: Schema.String,
		currentVersion: Schema.String,
		notes: Schema.NullOr(Schema.String),
	},
	UpToDate: {
		currentVersion: Schema.String,
	},
	Installing: {
		version: Schema.String,
		currentVersion: Schema.String,
	},
	Unavailable: {
		reason: UnavailableReason,
		currentVersion: Schema.String,
	},
});
export type UpdateCheckOutcome = typeof UpdateCheckOutcome.Type;

const DownloadProgress = Schema.Struct({
	version: Schema.String,
	downloadedBytes: Schema.Finite,
	totalBytes: Schema.NullOr(Schema.Finite),
});
type DownloadProgress = typeof DownloadProgress.Type;

const UpdateCommandFailure = UiSchema.TaggedEnum({
	CheckInProgress: {},
	InstallInProgress: { version: Schema.String },
	NoPendingUpdate: { requestedVersion: Schema.String },
	Network: { message: Schema.String },
	InvalidRelease: { message: Schema.String },
	SignatureVerification: { message: Schema.String },
	InstallFailed: { message: Schema.String },
});

export const UpdaterErrorKind = Schema.Literals([
	"busy",
	"staleUpdate",
	"network",
	"invalidRelease",
	"signatureVerification",
	"installFailed",
	"protocol",
]);
export type UpdaterErrorKind = typeof UpdaterErrorKind.Type;

export class UpdaterIpcError extends Schema.TaggedError<
	UpdaterIpcError,
	{ readonly brand: unique symbol }
>()("UpdaterIpcError", {
	kind: UpdaterErrorKind,
	reason: Schema.String,
}) {}

const decodeOutcome = Schema.decodeUnknownEffect(UpdateCheckOutcome);
const decodeCommandFailure = Schema.decodeUnknownOption(UpdateCommandFailure);
const decodeProgress = Schema.decodeUnknownOption(DownloadProgress);
const decodeInstallFinished = Schema.decodeUnknownOption(
	Schema.Struct({
		version: Schema.String,
		error: Schema.NullOr(UpdateCommandFailure),
	}),
);

type InstallFinished = {
	readonly version: string;
	readonly failure: UpdaterIpcError | null;
};

function mapInvokeFailure(cause: unknown): UpdaterIpcError {
	const parsed = decodeCommandFailure(cause);
	if (Option.isSome(parsed)) {
		return UpdateCommandFailure.match(parsed.value, {
			CheckInProgress: () =>
				new UpdaterIpcError({
					kind: "busy",
					reason: "An update check is already running.",
				}),
			InstallInProgress: () =>
				new UpdaterIpcError({
					kind: "busy",
					reason: "An update installation is already running.",
				}),
			NoPendingUpdate: ({ requestedVersion }) =>
				new UpdaterIpcError({
					kind: "staleUpdate",
					reason: `Version v${requestedVersion} is no longer queued. Check for updates again.`,
				}),
			Network: ({ message }) =>
				new UpdaterIpcError({
					kind: "network",
					reason: `Could not fetch the update from GitHub Releases (${message}).`,
				}),
			InvalidRelease: ({ message }) =>
				new UpdaterIpcError({
					kind: "invalidRelease",
					reason: `Invalid release manifest (${message}).`,
				}),
			SignatureVerification: ({ message }) =>
				new UpdaterIpcError({
					kind: "signatureVerification",
					reason: `Update signature verification failed (${message}).`,
				}),
			InstallFailed: ({ message }) =>
				new UpdaterIpcError({
					kind: "installFailed",
					reason: message,
				}),
		});
	}

	if (cause instanceof Error && cause.message !== "") {
		return new UpdaterIpcError({ kind: "protocol", reason: cause.message });
	}
	if (Predicate.isString(cause) && cause !== "") {
		return new UpdaterIpcError({ kind: "protocol", reason: cause });
	}
	return new UpdaterIpcError({
		kind: "protocol",
		reason: "Unexpected updater bridge failure.",
	});
}

function subscribeToEvent(
	transport: AppUpdaterTransport,
	event: string,
	onEvent: (payload: unknown) => void,
) {
	return Effect.acquireRelease(
		Effect.tryPromise({
			try: () => transport.listen(event, onEvent),
			catch: mapInvokeFailure,
		}).pipe(
			Effect.catch((error) =>
				Effect.logWarning("Failed to subscribe to updater event", {
					event,
					reason: error.reason,
				}).pipe(Effect.as(() => {})),
			),
		),
		(unlisten) => Effect.sync(() => unlisten()),
	);
}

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
	readonly checkForUpdate: Effect.Effect<UpdateCheckOutcome, UpdaterIpcError>;
	readonly installUpdate: (
		version: string,
	) => Effect.Effect<void, UpdaterIpcError>;
	readonly menuCheckRequests: Stream.Stream<void>;
	readonly downloadProgress: Stream.Stream<DownloadProgress>;
	readonly installFinished: Stream.Stream<InstallFinished>;
}

export function makeAppUpdater(
	transport: AppUpdaterTransport,
): AppUpdaterService {
	const checkForUpdate = Effect.gen(function* () {
		const raw = yield* Effect.tryPromise({
			try: () => transport.invoke("check_for_update"),
			catch: mapInvokeFailure,
		});
		return yield* decodeOutcome(raw).pipe(
			Effect.mapError(
				(error) =>
					new UpdaterIpcError({
						kind: "protocol",
						reason: `Invalid update check payload: ${error.message}`,
					}),
			),
		);
	}).pipe(Effect.withSpan("AppUpdater.checkForUpdate"));

	const installUpdate = Effect.fn("AppUpdater.installUpdate")(function* (
		version: string,
	) {
		yield* Effect.tryPromise({
			try: () => transport.invoke("install_update", { version }),
			catch: mapInvokeFailure,
		});
	});

	const menuCheckRequests = Stream.callback<void>(
		Effect.fnUntraced(function* (queue) {
			yield* subscribeToEvent(transport, MENU_CHECK_EVENT, () => {
				Queue.offerUnsafe(queue, undefined);
			});
		}),
	);

	const downloadProgress = Stream.callback<DownloadProgress>(
		Effect.fnUntraced(function* (queue) {
			yield* subscribeToEvent(transport, DOWNLOAD_PROGRESS_EVENT, (payload) => {
				const decoded = decodeProgress(payload);
				if (Option.isSome(decoded)) {
					Queue.offerUnsafe(queue, decoded.value);
				}
			});
		}),
	);

	const installFinished = Stream.callback<InstallFinished>(
		Effect.fnUntraced(function* (queue) {
			yield* subscribeToEvent(transport, INSTALL_FINISHED_EVENT, (payload) => {
				const decoded = decodeInstallFinished(payload);
				if (Option.isSome(decoded)) {
					const { version, error } = decoded.value;
					Queue.offerUnsafe(queue, {
						version,
						failure: error === null ? null : mapInvokeFailure(error),
					});
				}
			});
		}),
	);

	return {
		checkForUpdate,
		installUpdate,
		menuCheckRequests,
		downloadProgress,
		installFinished,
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
