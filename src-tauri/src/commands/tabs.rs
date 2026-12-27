use std::collections::HashSet;
use std::path::PathBuf;

use tauri::{AppHandle, Emitter, State};

use crate::commands::BackendState;
use crate::git::error::CommandError;
use crate::repositories::events::{
    OPERATION_STARTED_EVENT, OperationStartedEvent, REPOSITORY_CLOSED_EVENT, RepositoryClosedEvent,
};
use crate::repositories::registry::RepositoryId;
use crate::repositories::tabs::{SelectionSessionId, TabEntry, TabId, TabsSnapshot};

pub(crate) fn emit_active_operations_for_snapshot(
    app_handle: &AppHandle,
    state: &BackendState,
    snapshot: &TabsSnapshot,
) {
    let open_ids: HashSet<&RepositoryId> = snapshot
        .tabs
        .iter()
        .filter_map(|tab| match tab {
            TabEntry::Open { repository, .. } => Some(&repository.id),
            TabEntry::NotFound { .. } => None,
        })
        .collect();
    if open_ids.is_empty() {
        return;
    }
    for event in state.repositories().running_operations() {
        if open_ids.contains(&event.repository_id) {
            let _ = app_handle.emit(OPERATION_STARTED_EVENT, &event);
        }
    }
}

pub(crate) fn open_repository_ids(state: &BackendState) -> HashSet<RepositoryId> {
    state
        .repositories()
        .list()
        .into_iter()
        .map(|session| session.id)
        .collect()
}

/// Announces every repository of `before_ids` whose session has since closed.
pub(crate) fn emit_closed_repositories(
    app_handle: &AppHandle,
    state: &BackendState,
    before_ids: &HashSet<RepositoryId>,
) {
    for closed_id in before_ids.difference(&open_repository_ids(state)) {
        let _ = app_handle.emit(
            REPOSITORY_CLOSED_EVENT,
            &RepositoryClosedEvent {
                repository_id: closed_id.clone(),
            },
        );
    }
}

/// Returns the active webview navigation's selection session ID without
/// mutating session state so delayed calls cannot invalidate a live page.
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri passes managed state arguments by value"
)]
pub(crate) fn get_selection_session(state: State<'_, BackendState>) -> SelectionSessionId {
    state.tabs().current_selection_session()
}

/// Restores previously persisted tabs on launch without modifying `tabs.json`.
#[tauri::command]
pub(crate) async fn restore_tabs(
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<TabsSnapshot, CommandError> {
    let runner = state.runner().await?;
    let snapshot = state.tabs().restore(&runner, state.repositories()).await?;
    emit_active_operations_for_snapshot(&app_handle, &state, &snapshot);
    Ok(snapshot)
}

/// Opens a git working copy by filesystem path, focusing its tab or switching its
/// repository's tab when already open.
#[tauri::command]
pub(crate) async fn open_tab(
    path: String,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<TabsSnapshot, CommandError> {
    let runner = state.runner().await?;
    let before_ids = open_repository_ids(&state);
    let snapshot = state
        .tabs()
        .open(&runner, state.repositories(), PathBuf::from(path))
        .await?;
    // Opening a working copy of an open repository replaces that tab's session (AC-118).
    emit_closed_repositories(&app_handle, &state, &before_ids);
    emit_active_operations_for_snapshot(&app_handle, &state, &snapshot);
    Ok(snapshot)
}

/// Closes a tab and its backing repository session, updating `tabs.json`.
#[tauri::command]
pub(crate) async fn close_tab(
    tab_id: TabId,
    active_tab_id: Option<TabId>,
    selection_revision: Option<u64>,
    selection_session: Option<SelectionSessionId>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<TabsSnapshot, CommandError> {
    let before_ids = open_repository_ids(&state);
    let snapshot = state
        .tabs()
        .close(
            state.repositories(),
            &tab_id,
            active_tab_id.as_ref(),
            selection_revision,
            selection_session,
        )
        .await?;
    emit_closed_repositories(&app_handle, &state, &before_ids);
    Ok(snapshot)
}

/// Focuses an open tab and updates `tabs.json`.
#[tauri::command]
pub(crate) async fn set_active_tab(
    tab_id: TabId,
    selection_revision: Option<u64>,
    selection_session: Option<SelectionSessionId>,
    state: State<'_, BackendState>,
) -> Result<TabsSnapshot, CommandError> {
    state
        .tabs()
        .set_active(&tab_id, selection_revision, selection_session)
        .await
}

/// Returns any currently running mutating operations across open sessions.
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri passes managed state arguments by value"
)]
pub(crate) fn get_running_operations(state: State<'_, BackendState>) -> Vec<OperationStartedEvent> {
    state.repositories().running_operations()
}
