use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Runtime};
use ts_rs::TS;

use crate::repositories::registry::RepositoryId;

pub const REPOSITORY_CHANGED_EVENT: &str = "canopy://repository-changed";
pub const OPERATION_STARTED_EVENT: &str = "canopy://operation-started";
pub const OPERATION_FINISHED_EVENT: &str = "canopy://operation-finished";

/// Emitted when files, refs, `HEAD` or the index of an open repository change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryChangedEvent {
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

/// Event sink used by repository operations so tests can capture events
/// without launching a Tauri window.
pub(crate) trait RepositoryEventSink: Send + Sync {
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "event sink method used by slice 1 file watcher (NOT-988)"
        )
    )]
    fn emit_repository_changed(&self, payload: &RepositoryChangedEvent);
    fn emit_operation_started(&self, payload: &OperationStartedEvent);
    fn emit_operation_finished(&self, payload: &OperationFinishedEvent);
}

/// Emits repository lifecycle and operation events over Tauri's event bus.
#[expect(
    dead_code,
    reason = "used by mutating repository commands starting in slice 2"
)]
pub(crate) struct TauriEventSink<R: Runtime> {
    app_handle: AppHandle<R>,
}

impl<R: Runtime> TauriEventSink<R> {
    #[expect(
        dead_code,
        reason = "constructed by mutating repository commands starting in slice 2"
    )]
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
}
