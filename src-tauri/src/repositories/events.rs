use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Runtime};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::repositories::registry::RepositoryId;

pub const REPOSITORY_CHANGED_EVENT: &str = "canopy://repository-changed";
pub const REPOSITORY_CLOSED_EVENT: &str = "canopy://repository-closed";
pub const OPERATION_STARTED_EVENT: &str = "canopy://operation-started";
pub const OPERATION_FINISHED_EVENT: &str = "canopy://operation-finished";
pub const AUTO_FETCH_STATUS_EVENT: &str = "canopy://auto-fetch-status";
pub const SYNC_TRIGGERED_EVENT: &str = "canopy://sync-triggered";

/// Emitted when files, refs, `HEAD` or the index of an open repository change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryChangedEvent {
    pub repository_id: RepositoryId,
}

/// Emitted when an open repository session closes (tab closed or workspace closed).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryClosedEvent {
    pub repository_id: RepositoryId,
}

/// Emitted when a serialized mutating operation begins for a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OperationStartedEvent {
    pub repository_id: RepositoryId,
    pub operation: String,
    #[ts(type = "number")]
    pub revision: u64,
}

/// Emitted when a serialized mutating operation ends for a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OperationFinishedEvent {
    pub repository_id: RepositoryId,
    pub operation: String,
    pub succeeded: bool,
    #[ts(type = "number")]
    pub revision: u64,
}

/// Current background automatic-fetch state for a repository tab (AC-040).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum AutoFetchState {
    Idle,
    Running,
    Failed { error: CommandError },
}

/// Emitted whenever a repository tab's automatic fetch transitions between
/// `idle`, `running`, and `failed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AutoFetchStatusEvent {
    pub repository_id: RepositoryId,
    pub status: AutoFetchState,
    #[ts(type = "number")]
    pub revision: u64,
}

/// Reason a D3 sync refresh was triggered (tab open, manual Fetch, or 5-minute
/// automatic fetch) so downstream pull-request lookup (`I-020`) can react.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SyncTrigger {
    TabOpen,
    ManualFetch,
    AutoFetch,
}

/// Emitted on every D3 sync trigger for a repository session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SyncTriggeredEvent {
    pub repository_id: RepositoryId,
    pub trigger: SyncTrigger,
    #[ts(type = "number")]
    pub revision: u64,
}

/// Event sink used by repository operations so tests can capture events
/// without launching a Tauri window.
pub(crate) trait RepositoryEventSink: Send + Sync {
    fn emit_repository_changed(&self, payload: &RepositoryChangedEvent);
    fn emit_operation_started(&self, payload: &OperationStartedEvent);
    fn emit_operation_finished(&self, payload: &OperationFinishedEvent);
    fn emit_auto_fetch_status(&self, _payload: &AutoFetchStatusEvent) {}
    fn emit_sync_triggered(&self, _payload: &SyncTriggeredEvent) {}
}

/// Emits repository lifecycle and operation events over Tauri's event bus.
pub(crate) struct TauriEventSink<R: Runtime> {
    app_handle: AppHandle<R>,
}

impl<R: Runtime> TauriEventSink<R> {
    pub(crate) const fn new(app_handle: AppHandle<R>) -> Self {
        Self { app_handle }
    }
}

impl<R: Runtime> RepositoryEventSink for TauriEventSink<R> {
    fn emit_repository_changed(&self, payload: &RepositoryChangedEvent) {
        let _ = self.app_handle.emit(REPOSITORY_CHANGED_EVENT, payload);
    }

    fn emit_operation_started(&self, payload: &OperationStartedEvent) {
        let _ = self.app_handle.emit(OPERATION_STARTED_EVENT, payload);
    }

    fn emit_operation_finished(&self, payload: &OperationFinishedEvent) {
        let _ = self.app_handle.emit(OPERATION_FINISHED_EVENT, payload);
    }

    fn emit_auto_fetch_status(&self, payload: &AutoFetchStatusEvent) {
        let _ = self.app_handle.emit(AUTO_FETCH_STATUS_EVENT, payload);
    }

    fn emit_sync_triggered(&self, payload: &SyncTriggeredEvent) {
        let _ = self.app_handle.emit(SYNC_TRIGGERED_EVENT, payload);
    }
}
