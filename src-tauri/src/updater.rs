use std::ffi::OsStr;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use reqwest::redirect;
use rustix::fs::StatVfsMountFlags;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, Url};
use tauri_plugin_updater::{Config as UpdaterConfig, Error as PluginError, Update, UpdaterExt};

const STATUS_EVENT: &str = "canopy://update-status";
const ALLOWED_RELEASE_PATH_PREFIX: &str = "/g-bastianelli/canopy/releases/";
const ALLOWED_DOWNLOAD_PATH_PREFIX: &str = "/g-bastianelli/canopy/releases/download/";
const MAX_RELEASE_REDIRECTS: usize = 5;
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(30);
const PROGRESS_STEP_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum UnavailableReason {
    Unconfigured,
    NotBundled,
    ReadOnlyLocation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RetryMode {
    Install,
    Check,
}

/// The one source of truth for the banner: a reloaded webview reads it back
/// instead of reconstructing it from command results.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "_tag")]
pub(crate) enum UpdateStatus {
    #[default]
    Idle,
    Checking {
        visible: bool,
    },
    Available {
        version: String,
        notes: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    UpToDate {
        current_version: String,
    },
    Unavailable {
        reason: UnavailableReason,
    },
    CheckFailed {
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Installing {
        version: String,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        hidden: bool,
    },
    Restarting {
        version: String,
    },
    InstallFailed {
        version: String,
        reason: String,
        retry: RetryMode,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct StatusSnapshot {
    revision: u64,
    status: UpdateStatus,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum UpdateError {
    Network(String),
    InvalidRelease(String),
    SignatureVerification(String),
    Other(String),
}

impl UpdateError {
    fn reason(&self) -> String {
        match self {
            Self::Network(cause) => {
                format!("Could not fetch the update from GitHub Releases ({cause}).")
            }
            Self::InvalidRelease(cause) => format!("Invalid release manifest ({cause})."),
            Self::SignatureVerification(cause) => {
                format!("Update signature verification failed ({cause}).")
            }
            Self::Other(cause) => cause.clone(),
        }
    }

    fn retry_mode(&self) -> RetryMode {
        match self {
            Self::Network(_) | Self::Other(_) => RetryMode::Install,
            // A bad release must not stay installable: only a fresh check may queue one.
            Self::InvalidRelease(_) | Self::SignatureVerification(_) => RetryMode::Check,
        }
    }
}

#[derive(Debug, Clone)]
struct PendingEntry<T> {
    version: String,
    item: T,
}

#[derive(Debug)]
enum CheckResult<T> {
    Available {
        entry: PendingEntry<T>,
        notes: Option<String>,
    },
    UpToDate {
        current_version: String,
    },
    Unavailable(UnavailableReason),
    Failed(UpdateError),
}

#[derive(Debug)]
struct UpdaterState<T> {
    revision: u64,
    status: UpdateStatus,
    pending: Option<PendingEntry<T>>,
}

impl<T> Default for UpdaterState<T> {
    fn default() -> Self {
        Self {
            revision: 0,
            status: UpdateStatus::Idle,
            pending: None,
        }
    }
}

impl<T: Clone> UpdaterState<T> {
    fn snapshot(&self) -> StatusSnapshot {
        StatusSnapshot {
            revision: self.revision,
            status: self.status.clone(),
        }
    }

    fn set_status(&mut self, status: UpdateStatus) {
        if self.status != status {
            self.status = status;
            self.revision += 1;
        }
    }

    /// Returns whether a new check must run.
    fn request_check(&mut self, visible: bool) -> bool {
        match &mut self.status {
            UpdateStatus::Checking { visible: shown } => {
                if visible && !*shown {
                    *shown = true;
                    self.revision += 1;
                }
                false
            }
            // A menu check shows a dismissed install again instead of checking.
            UpdateStatus::Installing { hidden, .. } => {
                if visible && *hidden {
                    *hidden = false;
                    self.revision += 1;
                }
                false
            }
            UpdateStatus::Restarting { .. } => false,
            UpdateStatus::Idle
            | UpdateStatus::Available { .. }
            | UpdateStatus::UpToDate { .. }
            | UpdateStatus::Unavailable { .. }
            | UpdateStatus::CheckFailed { .. }
            | UpdateStatus::InstallFailed { .. } => {
                self.set_status(UpdateStatus::Checking { visible });
                true
            }
        }
    }

    fn finish_check(&mut self, result: CheckResult<T>) {
        // The startup check stays silent unless it finds an update.
        let visible = matches!(self.status, UpdateStatus::Checking { visible: true });
        let quiet = |status| if visible { status } else { UpdateStatus::Idle };
        let (status, pending) = match result {
            CheckResult::Available { entry, notes } => (
                UpdateStatus::Available {
                    version: entry.version.clone(),
                    notes,
                },
                Some(entry),
            ),
            CheckResult::UpToDate { current_version } => {
                (quiet(UpdateStatus::UpToDate { current_version }), None)
            }
            CheckResult::Unavailable(reason) => (quiet(UpdateStatus::Unavailable { reason }), None),
            CheckResult::Failed(error) => (
                quiet(UpdateStatus::CheckFailed {
                    reason: error.reason(),
                }),
                None,
            ),
        };
        self.pending = pending;
        self.set_status(status);
    }

    /// Returns the queued update when `version` is the one the banner offers.
    fn request_install(&mut self, version: &str) -> Option<T> {
        let offered = match &self.status {
            UpdateStatus::Available {
                version: queued, ..
            }
            | UpdateStatus::InstallFailed {
                version: queued,
                retry: RetryMode::Install,
                ..
            } => queued == version,
            UpdateStatus::Idle
            | UpdateStatus::Checking { .. }
            | UpdateStatus::UpToDate { .. }
            | UpdateStatus::Unavailable { .. }
            | UpdateStatus::CheckFailed { .. }
            | UpdateStatus::Installing { .. }
            | UpdateStatus::Restarting { .. }
            | UpdateStatus::InstallFailed {
                retry: RetryMode::Check,
                ..
            } => false,
        };
        if !offered {
            return None;
        }
        let item = self
            .pending
            .as_ref()
            .filter(|entry| entry.version == version)?
            .item
            .clone();
        self.set_status(UpdateStatus::Installing {
            version: version.to_owned(),
            downloaded_bytes: 0,
            total_bytes: None,
            hidden: false,
        });
        Some(item)
    }

    fn record_progress(&mut self, downloaded: u64, total: Option<u64>) {
        if let UpdateStatus::Installing {
            downloaded_bytes,
            total_bytes,
            ..
        } = &mut self.status
            && (*downloaded_bytes, *total_bytes) != (downloaded, total)
        {
            *downloaded_bytes = downloaded;
            *total_bytes = total;
            self.revision += 1;
        }
    }

    fn finish_install(&mut self, version: String, result: Result<(), UpdateError>) {
        let status = match result {
            Ok(()) => {
                self.pending = None;
                UpdateStatus::Restarting { version }
            }
            Err(error) => {
                let retry = error.retry_mode();
                if retry == RetryMode::Check {
                    self.pending = None;
                }
                UpdateStatus::InstallFailed {
                    version,
                    reason: error.reason(),
                    retry,
                }
            }
        };
        self.set_status(status);
    }

    fn dismiss(&mut self) {
        match &mut self.status {
            UpdateStatus::Checking { visible } => {
                if *visible {
                    *visible = false;
                    self.revision += 1;
                }
            }
            // Dismissing hides an install without stopping it.
            UpdateStatus::Installing { hidden, .. } => {
                if !*hidden {
                    *hidden = true;
                    self.revision += 1;
                }
            }
            UpdateStatus::Idle | UpdateStatus::Restarting { .. } => {}
            UpdateStatus::Available { .. }
            | UpdateStatus::UpToDate { .. }
            | UpdateStatus::Unavailable { .. }
            | UpdateStatus::CheckFailed { .. }
            | UpdateStatus::InstallFailed { .. } => self.set_status(UpdateStatus::Idle),
        }
    }
}

#[derive(Default)]
pub(crate) struct UpdaterStore(Mutex<UpdaterState<Update>>);

impl UpdaterStore {
    fn lock(&self) -> MutexGuard<'_, UpdaterState<Update>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

// Emitted after the lock is released; the revision lets the webview drop a stale event.
fn change_state<R>(app: &AppHandle, change: impl FnOnce(&mut UpdaterState<Update>) -> R) -> R {
    let store = app.state::<UpdaterStore>();
    let (result, changed) = {
        let mut state = store.lock();
        let before = state.revision;
        let result = change(&mut state);
        (result, (state.revision != before).then(|| state.snapshot()))
    };
    if let Some(snapshot) = changed {
        let _ = app.emit(STATUS_EVENT, snapshot);
    }
    result
}

pub(crate) fn is_plugin_configured(plugin_config: Option<&serde_json::Value>) -> bool {
    plugin_config
        .and_then(|value| UpdaterConfig::deserialize(value).ok())
        .is_some_and(|config| {
            // The plugin decodes the key as strict base64, so whitespace would break every install.
            !config.pubkey.is_empty()
                && !config.pubkey.contains(char::is_whitespace)
                // Without it a tampered manifest could pair a new version with an older archive.
                && config.require_signed_version
                && !config.endpoints.is_empty()
                && config
                    .endpoints
                    .iter()
                    .all(|url| is_github_release_url(url, ALLOWED_RELEASE_PATH_PREFIX))
        })
}

// Outside `*.app/Contents/MacOS` the plugin installs into the binary's parent,
// which would overwrite `target/debug`.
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
    if !is_plugin_configured(plugin_config) {
        return Some(UnavailableReason::Unconfigured);
    }
    None
}

// A mounted DMG or an App Translocation mount is read-only: the plugin would
// download the update and only then fail to swap the bundle.
fn read_only_location_reason(executable_path: &Path) -> Option<UnavailableReason> {
    let bundle_dir = executable_path.ancestors().nth(3)?;
    rustix::fs::statvfs(bundle_dir)
        .ok()?
        .f_flag
        .contains(StatVfsMountFlags::RDONLY)
        .then_some(UnavailableReason::ReadOnlyLocation)
}

fn is_clean_https_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && !url.path().contains("..")
}

fn is_github_release_url(url: &Url, path_prefix: &str) -> bool {
    is_update_e2e_server_url(url)
        || (is_clean_https_url(url)
            && url.host_str() == Some("github.com")
            && url.path().starts_with(path_prefix))
}

// `e2e/update-e2e.ts` serves its throwaway releases from loopback. Release
// builds never enable the feature, and debug-only gating keeps a stray flag inert.
#[cfg(all(feature = "update-e2e", debug_assertions))]
fn is_update_e2e_server_url(url: &Url) -> bool {
    url.scheme() == "http" && url.host_str() == Some("127.0.0.1")
}

#[cfg(not(all(feature = "update-e2e", debug_assertions)))]
fn is_update_e2e_server_url(_url: &Url) -> bool {
    false
}

fn is_allowed_release_redirect_url(url: &Url) -> bool {
    is_github_release_url(url, ALLOWED_RELEASE_PATH_PREFIX)
        || (is_clean_https_url(url)
            && matches!(
                url.host_str(),
                Some(
                    "objects.githubusercontent.com"
                        | "release-assets.githubusercontent.com"
                        | "github-releases.githubusercontent.com"
                )
            ))
}

fn github_releases_redirect_policy() -> redirect::Policy {
    redirect::Policy::custom(|attempt| {
        if attempt.previous().len() > MAX_RELEASE_REDIRECTS {
            return attempt.error("too many updater redirects");
        }
        if !is_allowed_release_redirect_url(attempt.url()) {
            return attempt.error("refusing redirect outside GitHub Releases");
        }
        attempt.follow()
    })
}

fn normalize_notes(notes: Option<String>) -> Option<String> {
    notes
        .map(|body| body.trim().to_owned())
        .filter(|body| !body.is_empty())
}

fn should_emit_progress(
    last_emitted_bytes: Option<u64>,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
) -> bool {
    let Some(previous) = last_emitted_bytes else {
        return true;
    };
    match total_bytes {
        // The banner shows whole percents, so only a percent change is worth an event.
        Some(total) if total > 0 => {
            downloaded_bytes.saturating_mul(100) / total != previous.saturating_mul(100) / total
        }
        _ => downloaded_bytes.saturating_sub(previous) >= PROGRESS_STEP_BYTES,
    }
}

// reqwest leaves the cause (timeout, DNS, TLS, refused redirect) out of its own text.
fn error_message(error: &dyn std::error::Error) -> String {
    let mut message = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        message.push_str(": ");
        message.push_str(&cause.to_string());
        source = cause.source();
    }
    message
}

fn classify_error(error: &PluginError, fallback: fn(String) -> UpdateError) -> UpdateError {
    let message = error_message(error);
    match error {
        // The plugin raises `Network` only for a non-2xx download, which means the
        // release changed since the check.
        PluginError::Network(_) => UpdateError::InvalidRelease(message),
        PluginError::Reqwest(req_err) if req_err.is_decode() || req_err.is_redirect() => {
            UpdateError::InvalidRelease(message)
        }
        PluginError::Reqwest(_) | PluginError::ReleaseNotFound => UpdateError::Network(message),
        PluginError::Minisign(_)
        | PluginError::Base64(_)
        | PluginError::SignatureUtf8(_)
        | PluginError::SignedVersionMismatch { .. }
        | PluginError::MissingSignedVersion => UpdateError::SignatureVerification(message),
        _ => fallback(message),
    }
}

/// Starts a check unless one or an install is running. The startup check is not
/// `visible`, so it stays silent unless it finds an update.
pub(crate) fn request_check(app: AppHandle, visible: bool) {
    if !change_state(&app, |state| state.request_check(visible)) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let task = tauri::async_runtime::spawn(check(app.clone()));
        // A panicking check must not leave the status stuck on `Checking`.
        let result = task.await.unwrap_or_else(|error| {
            CheckResult::Failed(UpdateError::Other(format!(
                "The update check stopped: {error}"
            )))
        });
        change_state(&app, |state| state.finish_check(result));
    });
}

async fn check(app: AppHandle) -> CheckResult<Update> {
    let current_version = app.package_info().version.to_string();
    let plugin_config = app.config().plugins.0.get("updater").cloned();
    let unavailable = tauri::async_runtime::spawn_blocking(move || {
        let current_exe = std::env::current_exe().ok();
        runtime_unavailability_reason(
            tauri::is_dev(),
            current_exe.as_deref(),
            plugin_config.as_ref(),
        )
        .or_else(|| current_exe.as_deref().and_then(read_only_location_reason))
    })
    .await
    // The guards panicked, so nothing vouches for this instance.
    .unwrap_or(Some(UnavailableReason::NotBundled));
    if let Some(reason) = unavailable {
        return CheckResult::Unavailable(reason);
    }

    // `build` only fails on the running executable (path, symlink, architecture),
    // never on the release, so this instance cannot be updated.
    let Ok(updater) = app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .configure_client(|client| {
            client
                .connect_timeout(CONNECT_TIMEOUT)
                .read_timeout(DOWNLOAD_READ_TIMEOUT)
                .redirect(github_releases_redirect_policy())
        })
        .build()
    else {
        return CheckResult::Unavailable(UnavailableReason::NotBundled);
    };

    let update = match updater.check().await {
        Ok(Some(update)) => update,
        Ok(None) => return CheckResult::UpToDate { current_version },
        Err(error) => {
            return CheckResult::Failed(classify_error(&error, UpdateError::InvalidRelease));
        }
    };
    if !is_github_release_url(&update.download_url, ALLOWED_DOWNLOAD_PATH_PREFIX) {
        return CheckResult::Failed(UpdateError::InvalidRelease(format!(
            "Refusing non-GitHub release asset URL: {}",
            update.download_url
        )));
    }
    let notes = normalize_notes(update.body.clone());
    CheckResult::Available {
        entry: PendingEntry {
            version: update.version.clone(),
            item: update,
        },
        notes,
    }
}

fn request_install(app: AppHandle, version: String) {
    let Some(update) = change_state(&app, |state| state.request_install(&version)) else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let task = tauri::async_runtime::spawn(install(app.clone(), update));
        // A panicking install must not leave the status stuck on `Installing`.
        let result = task.await.unwrap_or_else(|error| {
            Err(UpdateError::Other(format!(
                "The update install stopped: {error}"
            )))
        });
        let installed = result.is_ok();
        change_state(&app, |state| state.finish_install(version, result));
        if installed {
            app.request_restart();
        }
    });
}

async fn install(app: AppHandle, update: Update) -> Result<(), UpdateError> {
    let classify = |error: PluginError| classify_error(&error, UpdateError::Other);
    let mut downloaded_bytes: u64 = 0;
    let mut last_recorded_bytes: Option<u64> = None;
    let bytes = update
        .download(
            |chunk_length, total_bytes| {
                let chunk_u64 = u64::try_from(chunk_length).unwrap_or(u64::MAX);
                downloaded_bytes = downloaded_bytes.saturating_add(chunk_u64);
                if should_emit_progress(last_recorded_bytes, downloaded_bytes, total_bytes) {
                    last_recorded_bytes = Some(downloaded_bytes);
                    change_state(&app, |state| {
                        state.record_progress(downloaded_bytes, total_bytes);
                    });
                }
            },
            || {},
        )
        .await
        .map_err(classify)?;

    // Without a Content-Length the chunks never reach a total, so the banner
    // would never switch to "Installing".
    let total = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    change_state(&app, |state| state.record_progress(total, Some(total)));

    tauri::async_runtime::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(|join_error| {
            UpdateError::Other(format!("Updater installer task failed: {join_error}"))
        })?
        .map_err(classify)
}

/// Lets a webview that loads or reloads during a check or an install show it.
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri passes command arguments by value"
)]
pub(crate) fn get_update_status(store: State<'_, UpdaterStore>) -> StatusSnapshot {
    store.lock().snapshot()
}

/// Exposed instead of `updater:default` so the bundle, URL and concurrency guards
/// stay in Rust. The result arrives as a status change.
#[tauri::command]
pub(crate) fn check_for_update(app: AppHandle) {
    request_check(app, true);
}

/// Exposed instead of `updater:default` and `process:default` so only a checked,
/// signature-verified update can replace the bundle and restart the app.
#[tauri::command]
pub(crate) fn install_update(app: AppHandle, version: String) {
    request_install(app, version);
}

/// Hides the banner in the shared status, so a reloaded webview keeps it hidden.
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri passes command arguments by value"
)]
pub(crate) fn dismiss_update(app: AppHandle) {
    change_state(&app, UpdaterState::dismiss);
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
    fn plugin_configuration_requires_valid_config_with_pubkey_and_endpoints() {
        let valid = json!({
            "pubkey": "dW50cnVzdGVk",
            "requireSignedVersion": true,
            "endpoints": ["https://github.com/g-bastianelli/canopy/releases/latest/download/latest.json"]
        });

        assert!(!is_plugin_configured(None));
        assert!(!is_plugin_configured(Some(&json!({}))));
        assert!(!is_plugin_configured(Some(&json!({ "pubkey": "" }))));
        assert!(!is_plugin_configured(Some(
            &json!({ "pubkey": "dW50cnVzdGVk", "endpoints": [] })
        )));
        assert!(!is_plugin_configured(Some(&json!({
            "pubkey": "dW50cnVzdGVk\n",
            "requireSignedVersion": true,
            "endpoints": ["https://github.com/g-bastianelli/canopy/releases/latest/download/latest.json"]
        }))));
        assert!(!is_plugin_configured(Some(&json!({
            "pubkey": "dW50cnVzdGVk",
            "endpoints": ["https://github.com/g-bastianelli/canopy/releases/latest/download/latest.json"]
        }))));
        assert!(!is_plugin_configured(Some(&json!({
            "pubkey": "dW50cnVzdGVk",
            "requireSignedVersion": true,
            "endpoints": ["https://evil.example.com/latest.json"]
        }))));
        assert!(!is_plugin_configured(Some(&json!({
            "pubkey": "dW50cnVzdGVk",
            "requireSignedVersion": true,
            "endpoints": ["https://github.com/other-owner/canopy/releases/latest/download/latest.json"]
        }))));
        assert!(is_plugin_configured(Some(&valid)));
    }

    #[test]
    fn runtime_unavailability_checks_dev_and_bundle_before_pubkey() {
        let configured = json!({
            "pubkey": "dW50cnVzdGVk",
            "requireSignedVersion": true,
            "endpoints": ["https://github.com/g-bastianelli/canopy/releases/latest/download/latest.json"]
        });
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
            runtime_unavailability_reason(false, Some(bundled_exe), None),
            Some(UnavailableReason::Unconfigured)
        );
        assert_eq!(
            runtime_unavailability_reason(false, Some(bundled_exe), Some(&configured)),
            None
        );
    }

    #[test]
    fn read_only_location_detects_read_only_volumes() {
        let writable_bundle_exe = std::env::temp_dir().join("Contents/MacOS/canopy");
        assert_eq!(read_only_location_reason(&writable_bundle_exe), None);
        assert_eq!(
            read_only_location_reason(Path::new("/nonexistent/Canopy.app/Contents/MacOS/canopy")),
            None
        );
        // macOS mounts the sealed system volume read-only, like a DMG.
        #[cfg(target_os = "macos")]
        assert_eq!(
            read_only_location_reason(Path::new(
                "/System/Applications/Calculator.app/Contents/MacOS/Calculator"
            )),
            Some(UnavailableReason::ReadOnlyLocation)
        );
    }

    #[test]
    fn release_asset_and_redirect_allowlists_enforce_github_releases_boundary()
    -> Result<(), Box<dyn std::error::Error>> {
        let is_allowed_release_asset_url =
            |url: &Url| is_github_release_url(url, ALLOWED_DOWNLOAD_PATH_PREFIX);
        let valid_asset = Url::parse(
            "https://github.com/g-bastianelli/canopy/releases/download/v0.2.0/Canopy.app.tar.gz",
        )?;
        assert!(is_allowed_release_asset_url(&valid_asset));
        assert!(is_allowed_release_redirect_url(&valid_asset));

        let cdn_redirect = Url::parse(
            "https://release-assets.githubusercontent.com/github-production-release-asset/123?sp=r",
        )?;
        assert!(!is_allowed_release_asset_url(&cdn_redirect));
        assert!(is_allowed_release_redirect_url(&cdn_redirect));

        let objects_redirect = Url::parse(
            "https://objects.githubusercontent.com/github-production-release-asset-2e65be/123",
        )?;
        assert!(is_allowed_release_redirect_url(&objects_redirect));

        for rejected in [
            "http://github.com/g-bastianelli/canopy/releases/download/v0.2.0/Canopy.app.tar.gz",
            "https://github.com/other-owner/canopy/releases/download/v0.2.0/Canopy.app.tar.gz",
            "https://github.com/g-bastianelli/canopy/releases/download/../../other",
            "https://user@github.com/g-bastianelli/canopy/releases/download/v0.2.0/Canopy.app.tar.gz",
            "https://github.com:8443/g-bastianelli/canopy/releases/download/v0.2.0/Canopy.app.tar.gz",
            "https://evil.example.com/g-bastianelli/canopy/releases/download/v0.2.0/Canopy.app.tar.gz",
        ] {
            let parsed = Url::parse(rejected)?;
            assert!(
                !is_allowed_release_asset_url(&parsed),
                "expected asset rejection for {rejected}"
            );
            assert!(
                !is_allowed_release_redirect_url(&parsed),
                "expected redirect rejection for {rejected}"
            );
        }
        Ok(())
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
    fn progress_emits_on_percent_change_and_completion() {
        assert!(should_emit_progress(None, 4096, Some(200_000)));
        assert!(!should_emit_progress(Some(2_000), 3_000, Some(200_000)));
        assert!(should_emit_progress(Some(3_000), 4_000, Some(200_000)));
        assert!(should_emit_progress(Some(199_000), 200_000, Some(200_000)));
        assert!(!should_emit_progress(Some(200_000), 200_000, Some(200_000)));
        assert!(!should_emit_progress(Some(4096), 32_768, None));
        assert!(should_emit_progress(
            Some(4096),
            4096 + PROGRESS_STEP_BYTES,
            None
        ));
    }

    fn available(version: &str) -> CheckResult<&'static str> {
        CheckResult::Available {
            entry: PendingEntry {
                version: version.to_owned(),
                item: "payload",
            },
            notes: None,
        }
    }

    fn installing(hidden: bool) -> UpdateStatus {
        UpdateStatus::Installing {
            version: "0.2.0".to_owned(),
            downloaded_bytes: 0,
            total_bytes: None,
            hidden,
        }
    }

    #[test]
    fn the_startup_check_stays_silent_unless_it_finds_an_update() {
        let mut state: UpdaterState<&'static str> = UpdaterState::default();
        for result in [
            CheckResult::UpToDate {
                current_version: "0.1.0".to_owned(),
            },
            CheckResult::Unavailable(UnavailableReason::NotBundled),
            CheckResult::Failed(UpdateError::Network("offline".to_owned())),
        ] {
            assert!(state.request_check(false));
            state.finish_check(result);
            assert_eq!(state.status, UpdateStatus::Idle);
        }

        assert!(state.request_check(false));
        state.finish_check(available("0.2.0"));
        assert_eq!(
            state.status,
            UpdateStatus::Available {
                version: "0.2.0".to_owned(),
                notes: None
            }
        );
    }

    #[test]
    fn a_menu_check_shows_a_running_check_and_reports_every_outcome() {
        let mut state: UpdaterState<&'static str> = UpdaterState::default();
        assert!(state.request_check(false));
        assert!(!state.request_check(true));
        assert_eq!(state.status, UpdateStatus::Checking { visible: true });
        state.finish_check(CheckResult::Failed(UpdateError::Network(
            "offline".to_owned(),
        )));
        assert_eq!(
            state.status,
            UpdateStatus::CheckFailed {
                reason: "Could not fetch the update from GitHub Releases (offline).".to_owned()
            }
        );
    }

    #[test]
    fn a_check_finished_without_an_update_clears_the_queue() {
        let mut state: UpdaterState<&'static str> = UpdaterState::default();
        state.request_check(true);
        state.finish_check(available("0.2.0"));
        assert!(state.request_check(true));
        assert_eq!(state.request_install("0.2.0"), None);
        state.finish_check(CheckResult::UpToDate {
            current_version: "0.1.0".to_owned(),
        });
        assert_eq!(state.request_install("0.2.0"), None);
        assert!(state.pending.is_none());
    }

    #[test]
    fn only_the_offered_version_installs_and_a_bad_release_needs_a_new_check() {
        let mut state: UpdaterState<&'static str> = UpdaterState::default();
        state.request_check(false);
        state.finish_check(available("0.2.0"));
        assert_eq!(state.request_install("0.3.0"), None);
        assert_eq!(state.request_install("0.2.0"), Some("payload"));
        assert_eq!(state.status, installing(false));
        assert!(!state.request_check(false));
        assert_eq!(state.request_install("0.2.0"), None);

        state.finish_install(
            "0.2.0".to_owned(),
            Err(UpdateError::Network("timed out".to_owned())),
        );
        assert_eq!(state.request_install("0.2.0"), Some("payload"));

        state.finish_install(
            "0.2.0".to_owned(),
            Err(UpdateError::SignatureVerification("bad key".to_owned())),
        );
        assert_eq!(
            state.status,
            UpdateStatus::InstallFailed {
                version: "0.2.0".to_owned(),
                reason: "Update signature verification failed (bad key).".to_owned(),
                retry: RetryMode::Check,
            }
        );
        assert_eq!(state.request_install("0.2.0"), None);
        assert!(state.request_check(true));
    }

    #[test]
    fn a_dismissed_install_keeps_running_and_a_menu_check_shows_it_again() {
        let mut state: UpdaterState<&'static str> = UpdaterState::default();
        state.request_check(false);
        state.finish_check(available("0.2.0"));
        state.request_install("0.2.0");
        state.dismiss();
        assert_eq!(state.status, installing(true));
        state.record_progress(10, Some(100));
        assert!(!state.request_check(true));
        assert_eq!(
            state.status,
            UpdateStatus::Installing {
                version: "0.2.0".to_owned(),
                downloaded_bytes: 10,
                total_bytes: Some(100),
                hidden: false,
            }
        );
        state.finish_install("0.2.0".to_owned(), Ok(()));
        assert_eq!(
            state.status,
            UpdateStatus::Restarting {
                version: "0.2.0".to_owned()
            }
        );
        assert!(!state.request_check(true));
        state.dismiss();
        assert!(matches!(state.status, UpdateStatus::Restarting { .. }));
    }

    #[test]
    fn the_revision_moves_only_when_the_status_changes() {
        let mut state: UpdaterState<&'static str> = UpdaterState::default();
        state.dismiss();
        assert_eq!(state.revision, 0);
        state.request_check(true);
        state.request_check(true);
        assert_eq!(state.revision, 1);
        state.finish_check(available("0.2.0"));
        state.request_install("0.2.0");
        state.record_progress(5, Some(10));
        state.record_progress(5, Some(10));
        assert_eq!(state.revision, 4);
    }

    #[test]
    fn classify_errors_distinguishes_network_manifest_signature_and_install_failures() {
        assert_eq!(
            classify_error(
                &PluginError::Network(
                    "Download request failed with status: 404 Not Found".to_owned()
                ),
                UpdateError::Other
            ),
            UpdateError::InvalidRelease(
                "`Download request failed with status: 404 Not Found`".to_owned()
            )
        );
        assert_eq!(
            classify_error(&PluginError::ReleaseNotFound, UpdateError::InvalidRelease),
            UpdateError::Network(PluginError::ReleaseNotFound.to_string())
        );
        let bad_json_error = serde_json::from_str::<serde_json::Value>("not-json")
            .expect_err("invalid JSON literal must fail to parse");
        let plugin_json_error = PluginError::Serialization(bad_json_error);
        assert_eq!(
            classify_error(&plugin_json_error, UpdateError::InvalidRelease),
            UpdateError::InvalidRelease(plugin_json_error.to_string())
        );
        assert_eq!(
            classify_error(
                &PluginError::MissingSignedVersion,
                UpdateError::InvalidRelease
            ),
            UpdateError::SignatureVerification(PluginError::MissingSignedVersion.to_string())
        );
        assert_eq!(
            classify_error(&PluginError::TempDirNotOnSameMountPoint, UpdateError::Other),
            UpdateError::Other(PluginError::TempDirNotOnSameMountPoint.to_string())
        );
    }

    #[test]
    fn error_message_keeps_the_underlying_cause() {
        #[derive(Debug)]
        struct RequestError(std::io::Error);
        impl std::fmt::Display for RequestError {
            fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("error sending request")
            }
        }
        impl std::error::Error for RequestError {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                Some(&self.0)
            }
        }

        let error = RequestError(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "operation timed out",
        ));
        assert_eq!(
            error_message(&error),
            "error sending request: operation timed out"
        );
    }

    #[test]
    fn ipc_wire_format_uses_effect_tagged_enum_shape() -> Result<(), serde_json::Error> {
        let snapshot = StatusSnapshot {
            revision: 3,
            status: UpdateStatus::Installing {
                version: "0.2.0".to_owned(),
                downloaded_bytes: 10,
                total_bytes: None,
                hidden: false,
            },
        };
        assert_eq!(
            serde_json::to_value(snapshot)?,
            json!({
                "revision": 3,
                "status": {
                    "_tag": "Installing",
                    "version": "0.2.0",
                    "downloadedBytes": 10,
                    "totalBytes": null,
                    "hidden": false,
                },
            })
        );
        assert_eq!(
            serde_json::to_value(UpdateStatus::Idle)?,
            json!({ "_tag": "Idle" })
        );
        assert_eq!(
            serde_json::to_value(UpdateStatus::InstallFailed {
                version: "0.2.0".to_owned(),
                reason: "Read timed out".to_owned(),
                retry: RetryMode::Install,
            })?,
            json!({
                "_tag": "InstallFailed",
                "version": "0.2.0",
                "reason": "Read timed out",
                "retry": "install",
            })
        );
        Ok(())
    }
}
