use std::ffi::OsStr;
use std::path::Path;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_updater::{Error as PluginError, Update, UpdaterExt};

pub(crate) const MENU_CHECK_EVENT: &str = "canopy://menu-check-for-updates";
const DOWNLOAD_PROGRESS_EVENT: &str = "canopy://update-download-progress";
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(30);
const PROGRESS_STEP_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum UnavailableReason {
    Unconfigured,
    NotBundled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "_tag")]
pub(crate) enum UpdateCheckOutcome {
    #[serde(rename_all = "camelCase")]
    Available {
        version: String,
        current_version: String,
        notes: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    UpToDate { current_version: String },
    #[serde(rename_all = "camelCase")]
    Unavailable {
        reason: UnavailableReason,
        current_version: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "_tag")]
pub(crate) enum UpdateCommandError {
    CheckInProgress,
    InstallInProgress,
    #[serde(rename_all = "camelCase")]
    NoPendingUpdate {
        requested_version: String,
    },
    #[serde(rename_all = "camelCase")]
    Network {
        message: String,
    },
    #[serde(rename_all = "camelCase")]
    InvalidRelease {
        message: String,
    },
    #[serde(rename_all = "camelCase")]
    SignatureVerification {
        message: String,
    },
    #[serde(rename_all = "camelCase")]
    InstallFailed {
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgressPayload {
    version: String,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Activity {
    #[default]
    Idle,
    Checking,
    Installing,
}

#[derive(Debug, Clone)]
struct PendingEntry<T> {
    version: String,
    item: T,
}

#[derive(Debug)]
struct Coordinator<T> {
    activity: Activity,
    pending: Option<PendingEntry<T>>,
}

impl<T> Default for Coordinator<T> {
    fn default() -> Self {
        Self {
            activity: Activity::Idle,
            pending: None,
        }
    }
}

impl<T: Clone> Coordinator<T> {
    fn begin_check(&mut self) -> Result<(), UpdateCommandError> {
        match self.activity {
            Activity::Idle => {
                self.activity = Activity::Checking;
                Ok(())
            }
            Activity::Checking => Err(UpdateCommandError::CheckInProgress),
            Activity::Installing => Err(UpdateCommandError::InstallInProgress),
        }
    }

    fn finish_check_available(&mut self, version: String, item: T) {
        self.activity = Activity::Idle;
        self.pending = Some(PendingEntry { version, item });
    }

    fn finish_check_none(&mut self) {
        self.activity = Activity::Idle;
        self.pending = None;
    }

    fn begin_install(&mut self, requested_version: &str) -> Result<T, UpdateCommandError> {
        match self.activity {
            Activity::Checking => Err(UpdateCommandError::CheckInProgress),
            Activity::Installing => Err(UpdateCommandError::InstallInProgress),
            Activity::Idle => {
                let Some(entry) = &self.pending else {
                    return Err(UpdateCommandError::NoPendingUpdate {
                        requested_version: requested_version.to_owned(),
                    });
                };
                if entry.version != requested_version {
                    return Err(UpdateCommandError::NoPendingUpdate {
                        requested_version: requested_version.to_owned(),
                    });
                }
                let item = entry.item.clone();
                self.activity = Activity::Installing;
                Ok(item)
            }
        }
    }

    fn finish_install(&mut self) {
        self.activity = Activity::Idle;
        self.pending = None;
    }

    fn reset_activity(&mut self) {
        self.activity = Activity::Idle;
    }
}

struct Store<T> {
    inner: Mutex<Coordinator<T>>,
}

impl<T> Default for Store<T> {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Coordinator::default()),
        }
    }
}

impl<T: Clone> Store<T> {
    fn lock(&self) -> std::sync::MutexGuard<'_, Coordinator<T>> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn start_check(&self) -> Result<ActivityGuard<'_, T>, UpdateCommandError> {
        self.lock().begin_check()?;
        Ok(ActivityGuard {
            store: self,
            armed: true,
        })
    }

    fn start_install(
        &self,
        requested_version: &str,
    ) -> Result<(T, ActivityGuard<'_, T>), UpdateCommandError> {
        let item = self.lock().begin_install(requested_version)?;
        Ok((
            item,
            ActivityGuard {
                store: self,
                armed: true,
            },
        ))
    }
}

#[derive(Default)]
pub(crate) struct UpdaterStore(Store<Update>);

struct ActivityGuard<'a, T: Clone> {
    store: &'a Store<T>,
    armed: bool,
}

impl<T: Clone> ActivityGuard<'_, T> {
    fn finish_check_available(mut self, version: String, item: T) {
        self.store.lock().finish_check_available(version, item);
        self.armed = false;
    }

    fn finish_check_none(mut self) {
        self.store.lock().finish_check_none();
        self.armed = false;
    }

    fn finish_install(mut self) {
        self.store.lock().finish_install();
        self.armed = false;
    }
}

impl<T: Clone> Drop for ActivityGuard<'_, T> {
    fn drop(&mut self) {
        if self.armed {
            self.store.lock().reset_activity();
        }
    }
}

fn configured_pubkey(plugin_config: Option<&serde_json::Value>) -> Option<&str> {
    plugin_config?
        .get("pubkey")?
        .as_str()
        .map(str::trim)
        .filter(|key| !key.is_empty())
}

// `tauri-plugin-updater` falls back to `executable_path.parent()` on macOS when
// the binary is not inside `*.app/Contents/MacOS`, which would overwrite
// `target/debug` if an unbundled binary ever installed an update.
fn is_bundled_macos_executable(executable_path: &Path) -> bool {
    let Some(macos_dir) = executable_path.parent() else {
        return false;
    };
    if macos_dir.file_name() != Some(OsStr::new("MacOS")) {
        return false;
    }
    let Some(contents_dir) = macos_dir.parent() else {
        return false;
    };
    if contents_dir.file_name() != Some(OsStr::new("Contents")) {
        return false;
    }
    let Some(bundle_dir) = contents_dir.parent() else {
        return false;
    };
    bundle_dir.extension() == Some(OsStr::new("app"))
        && bundle_dir.file_stem().is_some_and(|stem| !stem.is_empty())
}

fn runtime_unavailability_reason(
    is_dev: bool,
    executable_path: Option<&Path>,
    plugin_config: Option<&serde_json::Value>,
) -> Option<UnavailableReason> {
    if is_dev || !executable_path.is_some_and(is_bundled_macos_executable) {
        return Some(UnavailableReason::NotBundled);
    }
    if configured_pubkey(plugin_config).is_none() {
        return Some(UnavailableReason::Unconfigured);
    }
    None
}

fn normalize_notes(notes: Option<String>) -> Option<String> {
    notes.and_then(|body| {
        let trimmed = body.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_owned())
        }
    })
}

fn should_emit_progress(
    last_emitted_bytes: Option<u64>,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
) -> bool {
    let Some(previous) = last_emitted_bytes else {
        return true;
    };
    if total_bytes.is_some_and(|total| downloaded_bytes >= total) {
        return downloaded_bytes > previous;
    }
    downloaded_bytes.saturating_sub(previous) >= PROGRESS_STEP_BYTES
}

fn classify_check_error(error: &PluginError) -> UpdateCommandError {
    let message = error.to_string();
    match error {
        PluginError::Reqwest(req_err) if req_err.is_decode() => {
            UpdateCommandError::InvalidRelease { message }
        }
        PluginError::Reqwest(_) | PluginError::Network(_) | PluginError::ReleaseNotFound => {
            UpdateCommandError::Network { message }
        }
        PluginError::Minisign(_)
        | PluginError::Base64(_)
        | PluginError::SignatureUtf8(_)
        | PluginError::SignedVersionMismatch { .. }
        | PluginError::MissingSignedVersion => {
            UpdateCommandError::SignatureVerification { message }
        }
        _ => UpdateCommandError::InvalidRelease { message },
    }
}

fn classify_install_error(error: &PluginError) -> UpdateCommandError {
    let message = error.to_string();
    match error {
        PluginError::Reqwest(_) | PluginError::Network(_) | PluginError::ReleaseNotFound => {
            UpdateCommandError::Network { message }
        }
        PluginError::Minisign(_)
        | PluginError::Base64(_)
        | PluginError::SignatureUtf8(_)
        | PluginError::SignedVersionMismatch { .. }
        | PluginError::MissingSignedVersion => {
            UpdateCommandError::SignatureVerification { message }
        }
        _ => UpdateCommandError::InstallFailed { message },
    }
}

/// Checks GitHub Releases for a newer signed Canopy version without exposing
/// generic `updater:default` capabilities to the webview, enforcing `.app`
/// bundle path safety and serializing checks in Rust.
#[tauri::command]
pub(crate) async fn check_for_update(
    app: AppHandle,
    store: State<'_, UpdaterStore>,
) -> Result<UpdateCheckOutcome, UpdateCommandError> {
    let current_version = app.package_info().version.to_string();
    let current_exe = std::env::current_exe().ok();
    if let Some(reason) = runtime_unavailability_reason(
        tauri::is_dev(),
        current_exe.as_deref(),
        app.config().plugins.0.get("updater"),
    ) {
        return Ok(UpdateCheckOutcome::Unavailable {
            reason,
            current_version,
        });
    }

    let guard = store.0.start_check()?;

    let updater = match app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .configure_client(|client| {
            client
                .connect_timeout(CONNECT_TIMEOUT)
                .read_timeout(DOWNLOAD_READ_TIMEOUT)
        })
        .build()
    {
        Ok(updater) => updater,
        Err(PluginError::FailedToDetermineExtractPath) => {
            guard.finish_check_none();
            return Ok(UpdateCheckOutcome::Unavailable {
                reason: UnavailableReason::NotBundled,
                current_version,
            });
        }
        Err(error) => return Err(classify_check_error(&error)),
    };

    let update = updater
        .check()
        .await
        .map_err(|error| classify_check_error(&error))?;

    let Some(update) = update else {
        guard.finish_check_none();
        return Ok(UpdateCheckOutcome::UpToDate { current_version });
    };

    let version = update.version.clone();
    let notes = normalize_notes(update.body.clone());
    guard.finish_check_available(version.clone(), update);

    Ok(UpdateCheckOutcome::Available {
        version,
        current_version,
        notes,
    })
}

/// Downloads, verifies, and installs the previously checked Canopy update and
/// requests an application restart, keeping bundle replacement and process
/// lifecycle inside Rust rather than granting `updater:default` or
/// `process:default` permissions to the webview.
#[tauri::command]
pub(crate) async fn install_update(
    app: AppHandle,
    store: State<'_, UpdaterStore>,
    version: String,
) -> Result<(), UpdateCommandError> {
    let current_exe = std::env::current_exe().ok();
    if runtime_unavailability_reason(
        tauri::is_dev(),
        current_exe.as_deref(),
        app.config().plugins.0.get("updater"),
    )
    .is_some()
    {
        return Err(UpdateCommandError::InstallFailed {
            message: "Updates can only be installed from a packaged Canopy.app bundle.".to_owned(),
        });
    }

    let (update, guard) = store.0.start_install(&version)?;

    let mut downloaded_bytes: u64 = 0;
    let mut last_emitted_bytes: Option<u64> = None;
    let progress_app = app.clone();
    let progress_version = version.clone();

    let bytes = update
        .download(
            move |chunk_length, total_bytes| {
                let chunk_u64 = u64::try_from(chunk_length).unwrap_or(u64::MAX);
                downloaded_bytes = downloaded_bytes.saturating_add(chunk_u64);
                if should_emit_progress(last_emitted_bytes, downloaded_bytes, total_bytes) {
                    last_emitted_bytes = Some(downloaded_bytes);
                    let _ = progress_app.emit(
                        DOWNLOAD_PROGRESS_EVENT,
                        DownloadProgressPayload {
                            version: progress_version.clone(),
                            downloaded_bytes,
                            total_bytes,
                        },
                    );
                }
            },
            || {},
        )
        .await
        .map_err(|error| classify_install_error(&error))?;

    tauri::async_runtime::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(|join_error| UpdateCommandError::InstallFailed {
            message: format!("Updater installer task failed: {join_error}"),
        })?
        .map_err(|error| classify_install_error(&error))?;

    guard.finish_install();
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn bundled_executable_guard_rejects_unbundled_and_dev_paths() {
        assert!(!is_bundled_macos_executable(Path::new(
            "/Users/dev/canopy/src-tauri/target/debug/canopy"
        )));
        assert!(!is_bundled_macos_executable(Path::new(
            "/Users/dev/canopy/src-tauri/target/release/canopy"
        )));
        assert!(!is_bundled_macos_executable(Path::new(
            "/tmp/Contents/MacOS/canopy"
        )));
        assert!(!is_bundled_macos_executable(Path::new(
            "/Applications/.app/Contents/MacOS/canopy"
        )));
        assert!(!is_bundled_macos_executable(Path::new(
            "/Applications/Canopy.app/Contents/Resources/canopy"
        )));
        assert!(is_bundled_macos_executable(Path::new(
            "/Applications/Canopy.app/Contents/MacOS/canopy"
        )));
        assert!(is_bundled_macos_executable(Path::new(
            "/Users/dev/Desktop/Canopy.app/Contents/MacOS/canopy"
        )));
    }

    #[test]
    fn runtime_unavailability_checks_dev_and_bundle_before_pubkey() {
        let configured = json!({ "pubkey": "dW50cnVzdGVk" });
        let bundled_exe = Path::new("/Applications/Canopy.app/Contents/MacOS/canopy");
        let debug_exe = Path::new("/Users/dev/canopy/src-tauri/target/debug/canopy");

        assert_eq!(
            runtime_unavailability_reason(true, Some(bundled_exe), Some(&configured)),
            Some(UnavailableReason::NotBundled)
        );
        assert_eq!(
            runtime_unavailability_reason(false, Some(debug_exe), Some(&configured)),
            Some(UnavailableReason::NotBundled)
        );
        assert_eq!(
            runtime_unavailability_reason(false, None, Some(&configured)),
            Some(UnavailableReason::NotBundled)
        );
        assert_eq!(
            runtime_unavailability_reason(false, Some(bundled_exe), Some(&json!({ "pubkey": "" }))),
            Some(UnavailableReason::Unconfigured)
        );
        assert_eq!(
            runtime_unavailability_reason(false, Some(bundled_exe), Some(&configured)),
            None
        );
    }

    #[test]
    fn configured_pubkey_rejects_missing_or_blank_keys() {
        assert_eq!(configured_pubkey(None), None);
        assert_eq!(configured_pubkey(Some(&json!({}))), None);
        assert_eq!(configured_pubkey(Some(&json!({ "pubkey": "" }))), None);
        assert_eq!(
            configured_pubkey(Some(&json!({ "pubkey": "   \n " }))),
            None
        );
        assert_eq!(
            configured_pubkey(Some(&json!({ "pubkey": "  dW50cnVzdGVk  " }))),
            Some("dW50cnVzdGVk")
        );
    }

    #[test]
    fn normalize_notes_trims_and_drops_empty_bodies() {
        assert_eq!(normalize_notes(None), None);
        assert_eq!(normalize_notes(Some(String::new())), None);
        assert_eq!(normalize_notes(Some("   \n\t  ".to_owned())), None);
        assert_eq!(
            normalize_notes(Some("  Faster lane layout  \n".to_owned())),
            Some("Faster lane layout".to_owned())
        );
    }

    #[test]
    fn progress_throttles_intermediate_chunks_and_emits_completion() {
        assert!(should_emit_progress(None, 4096, Some(200_000)));
        assert!(!should_emit_progress(Some(4096), 32_768, Some(200_000)));
        assert!(should_emit_progress(
            Some(4096),
            4096 + PROGRESS_STEP_BYTES,
            Some(200_000)
        ));
        assert!(should_emit_progress(Some(190_000), 200_000, Some(200_000)));
        assert!(!should_emit_progress(Some(200_000), 200_000, Some(200_000)));
    }

    #[test]
    fn store_serializes_checks_and_installs_and_recovers_on_drop() -> Result<(), UpdateCommandError>
    {
        let store: Store<&'static str> = Store::default();

        {
            let guard = store.start_check()?;
            assert_eq!(
                store.start_check().err(),
                Some(UpdateCommandError::CheckInProgress)
            );
            assert_eq!(
                store.start_install("0.2.0").err(),
                Some(UpdateCommandError::CheckInProgress)
            );
            // Simulate an aborted check without calling finish_*.
            drop(guard);
        }

        let guard = store.start_check()?;
        guard.finish_check_available("0.2.0".to_owned(), "payload-0.2.0");

        assert_eq!(
            store.start_install("0.3.0").err(),
            Some(UpdateCommandError::NoPendingUpdate {
                requested_version: "0.3.0".to_owned()
            })
        );

        {
            let (payload, install_guard) = store.start_install("0.2.0")?;
            assert_eq!(payload, "payload-0.2.0");
            assert_eq!(
                store.start_check().err(),
                Some(UpdateCommandError::InstallInProgress)
            );
            assert_eq!(
                store.start_install("0.2.0").err(),
                Some(UpdateCommandError::InstallInProgress)
            );
            // Simulate a transient download error: pending update stays retryable.
            drop(install_guard);
        }

        let (payload, install_guard) = store.start_install("0.2.0")?;
        assert_eq!(payload, "payload-0.2.0");
        install_guard.finish_install();

        assert_eq!(
            store.start_install("0.2.0").err(),
            Some(UpdateCommandError::NoPendingUpdate {
                requested_version: "0.2.0".to_owned()
            })
        );
        Ok(())
    }

    #[test]
    fn classify_errors_distinguishes_network_manifest_signature_and_install_failures() {
        assert_eq!(
            classify_check_error(&PluginError::Network("timeout".to_owned())),
            UpdateCommandError::Network {
                message: "`timeout`".to_owned()
            }
        );
        assert_eq!(
            classify_check_error(&PluginError::ReleaseNotFound),
            UpdateCommandError::Network {
                message: PluginError::ReleaseNotFound.to_string()
            }
        );
        let bad_json_error = serde_json::from_str::<serde_json::Value>("not-json")
            .expect_err("invalid JSON literal must fail to parse");
        let plugin_json_error = PluginError::Serialization(bad_json_error);
        assert_eq!(
            classify_check_error(&plugin_json_error),
            UpdateCommandError::InvalidRelease {
                message: plugin_json_error.to_string()
            }
        );
        assert_eq!(
            classify_check_error(&PluginError::MissingSignedVersion),
            UpdateCommandError::SignatureVerification {
                message: PluginError::MissingSignedVersion.to_string()
            }
        );
        assert_eq!(
            classify_install_error(&PluginError::TempDirNotOnSameMountPoint),
            UpdateCommandError::InstallFailed {
                message: PluginError::TempDirNotOnSameMountPoint.to_string()
            }
        );
    }

    #[test]
    fn ipc_wire_format_uses_effect_tagged_enum_shape() -> Result<(), serde_json::Error> {
        let outcome = UpdateCheckOutcome::Available {
            version: "0.2.0".to_owned(),
            current_version: "0.1.0".to_owned(),
            notes: Some("Faster graph rendering".to_owned()),
        };
        assert_eq!(
            serde_json::to_value(outcome)?,
            json!({
                "_tag": "Available",
                "version": "0.2.0",
                "currentVersion": "0.1.0",
                "notes": "Faster graph rendering",
            })
        );

        let error = UpdateCommandError::NoPendingUpdate {
            requested_version: "0.2.0".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(error)?,
            json!({
                "_tag": "NoPendingUpdate",
                "requestedVersion": "0.2.0",
            })
        );
        Ok(())
    }
}
