use std::path::PathBuf;

use tauri::{AppHandle, Emitter, State};

use crate::commands::BackendState;
use crate::git::error::CommandError;
use crate::repositories::events::{REPOSITORY_CLOSED_EVENT, RepositoryClosedEvent};
use crate::repositories::registry::{RepositoryId, RepositorySession};

/// Opens a git working copy by filesystem path and returns its session id.
#[tauri::command]
pub(crate) async fn open_repository(
    path: String,
    state: State<'_, BackendState>,
) -> Result<RepositorySession, CommandError> {
    let runner = state.runner().await?;
    state
        .repositories()
        .open(&runner, PathBuf::from(path))
        .await
}

/// Closes an open repository session by id.
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri passes command arguments by value"
)]
pub(crate) fn close_repository(
    repository_id: RepositoryId,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<(), CommandError> {
    state.repositories().close(&repository_id)?;
    let _ = app_handle.emit(
        REPOSITORY_CLOSED_EVENT,
        &RepositoryClosedEvent { repository_id },
    );
    Ok(())
}

/// Lists all currently open repository sessions in registration order.
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri passes managed state arguments by value"
)]
pub(crate) fn list_repositories(state: State<'_, BackendState>) -> Vec<RepositorySession> {
    state.repositories().list()
}
