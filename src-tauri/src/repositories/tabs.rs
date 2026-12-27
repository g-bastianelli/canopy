use std::collections::HashSet;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};
use tauri::async_runtime::{Mutex as AsyncMutex, RwLock as AsyncRwLock, spawn_blocking};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::runner::ProcessRunner;
use crate::repositories::registry::{
    RepositoryId, RepositoryRegistry, RepositorySession, display_name_for_path,
};
use crate::shell_env::ExecutableKind;

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Opaque identifier for a tab in the app shell.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(transparent)]
#[ts(type = "string")]
pub struct TabId(String);

impl fmt::Display for TabId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Opaque identifier for a webview navigation session so delayed selection
/// commands from a superseded page load cannot override the live page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(transparent)]
#[ts(type = "number")]
pub struct SelectionSessionId(u64);

impl Default for SelectionSessionId {
    fn default() -> Self {
        Self(1)
    }
}

/// Public summary of a tab shown in the frontend tab bar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum TabEntry {
    #[serde(rename_all = "camelCase")]
    Open {
        id: TabId,
        repository: RepositorySession,
    },
    #[serde(rename_all = "camelCase")]
    NotFound {
        id: TabId,
        name: String,
        path: String,
        reason: String,
    },
}

/// Full tab-bar state returned after restore, open, close, or focus changes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TabsSnapshot {
    pub tabs: Vec<TabEntry>,
    pub active_tab_id: Option<TabId>,
    #[ts(type = "number")]
    pub revision: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PersistedTabs {
    tabs: Vec<String>,
    #[serde(default)]
    active_tab: Option<String>,
}

#[derive(Debug, Clone)]
enum StoredTab {
    Open {
        id: TabId,
        repository: RepositorySession,
        canonical_path: PathBuf,
        common_git_dir: PathBuf,
    },
    NotFound {
        id: TabId,
        name: String,
        path: String,
        reason: String,
    },
}

impl StoredTab {
    fn id(&self) -> &TabId {
        match self {
            Self::Open { id, .. } | Self::NotFound { id, .. } => id,
        }
    }

    fn persisted_path(&self) -> String {
        match self {
            Self::Open { canonical_path, .. } => canonical_path.to_string_lossy().into_owned(),
            Self::NotFound { path, .. } => path.clone(),
        }
    }

    fn to_entry(&self) -> TabEntry {
        match self {
            Self::Open { id, repository, .. } => TabEntry::Open {
                id: id.clone(),
                repository: repository.clone(),
            },
            Self::NotFound {
                id,
                name,
                path,
                reason,
            } => TabEntry::NotFound {
                id: id.clone(),
                name: name.clone(),
                path: path.clone(),
                reason: reason.clone(),
            },
        }
    }
}

#[derive(Debug, Default)]
struct TabState {
    persistence_path: Option<PathBuf>,
    persistence_error: Option<String>,
    restored: bool,
    next_id: u64,
    snapshot_revision: u64,
    last_selection_session: SelectionSessionId,
    last_selection_revision: u64,
    tabs: Vec<StoredTab>,
    active_tab_id: Option<TabId>,
}

impl TabState {
    fn next_tab_id(&mut self) -> TabId {
        self.next_id += 1;
        TabId(format!("tab-{}", self.next_id))
    }

    fn last_revision_for_session(&self, session: SelectionSessionId) -> u64 {
        if self.last_selection_session == session {
            self.last_selection_revision
        } else {
            0
        }
    }

    fn record_selection_revision(&mut self, session: SelectionSessionId, revision: u64) {
        if self.last_selection_session == session {
            self.last_selection_revision = self.last_selection_revision.max(revision);
        } else {
            self.last_selection_session = session;
            self.last_selection_revision = revision;
        }
    }

    fn snapshot(&self) -> TabsSnapshot {
        TabsSnapshot {
            tabs: self.tabs.iter().map(StoredTab::to_entry).collect(),
            active_tab_id: self.active_tab_id.clone(),
            revision: self.snapshot_revision,
        }
    }

    /// Finds the tab that `path` takes over: its own when already open, else the
    /// active `source` tab, else a tab of the same repository (one tab per
    /// repository). Returns the slot and the session that must close.
    fn slot_for(
        &self,
        path: &Path,
        common_git_dir: &Path,
        source: Option<&RepositoryId>,
    ) -> Result<(Option<usize>, Option<RepositoryId>), CommandError> {
        // A slow worktree lookup must never replace a different or closed tab.
        let source_slot = source
            .map(|source| {
                self.tabs
                    .iter()
                    .position(|tab| {
                        matches!(tab, StoredTab::Open { id, repository, .. }
                            if &repository.id == source && Some(id) == self.active_tab_id.as_ref())
                    })
                    .ok_or_else(|| CommandError::internal("The source tab is no longer active."))
            })
            .transpose()?;
        let existing = self.tabs.iter().position(|tab| match tab {
            StoredTab::Open { canonical_path, .. } => canonical_path == path,
            StoredTab::NotFound {
                path: stored_path, ..
            } => Path::new(stored_path) == path,
        });
        // Focusing an existing tab leaves the source session open, even when busy.
        if existing.is_some() {
            return Ok((existing, None));
        }
        if let Some(source) = source {
            return Ok((source_slot, Some(source.clone())));
        }
        // Restored tabs may hold several working copies of one repository: prefer the active one.
        let same_repository = |tab: &StoredTab| match tab {
            StoredTab::Open {
                repository,
                common_git_dir: dir,
                ..
            } if dir == common_git_dir => Some(repository.id.clone()),
            StoredTab::Open { .. } | StoredTab::NotFound { .. } => None,
        };
        let sibling = self
            .tabs
            .iter()
            .position(|tab| {
                Some(tab.id()) == self.active_tab_id.as_ref() && same_repository(tab).is_some()
            })
            .or_else(|| {
                self.tabs
                    .iter()
                    .position(|tab| same_repository(tab).is_some())
            });
        Ok((
            sibling,
            sibling.and_then(|index| same_repository(&self.tabs[index])),
        ))
    }

    fn commit_open_tab(
        &mut self,
        slot: Option<usize>,
        canonical_path: PathBuf,
        common_git_dir: PathBuf,
        repository: RepositorySession,
    ) -> TabsSnapshot {
        let id = match slot {
            Some(index) => self.tabs[index].id().clone(),
            None => self.next_tab_id(),
        };
        let tab = StoredTab::Open {
            id: id.clone(),
            repository,
            canonical_path,
            common_git_dir,
        };
        if let Some(index) = slot {
            self.tabs[index] = tab;
        } else {
            self.tabs.push(tab);
        }
        self.active_tab_id = Some(id);
        self.restored = true;
        self.bump_snapshot()
    }

    fn bump_snapshot(&mut self) -> TabsSnapshot {
        self.snapshot_revision += 1;
        self.snapshot()
    }
}

/// Resolves the working copy to open, refusing a path that changed repository
/// since the caller verified it.
async fn resolve_open_target(
    runner: &Arc<ProcessRunner>,
    path: PathBuf,
    expected_common_dir: Option<PathBuf>,
) -> Result<(PathBuf, PathBuf), CommandError> {
    let runner = Arc::clone(runner);
    let (canonical_path, common_git_dir) =
        spawn_blocking(move || runner.resolve_working_copy_paths(&path))
            .await
            .map_err(|error| CommandError::internal(format!("Task join error: {error}")))??;
    if expected_common_dir.is_some_and(|expected| expected != common_git_dir) {
        return Err(CommandError::internal(format!(
            "Worktree folder `{}` now belongs to a different git repository.",
            canonical_path.display()
        )));
    }
    Ok((canonical_path, common_git_dir))
}

/// Manages open and restored-not-found tabs, their order, active selection, and
/// JSON persistence in the application data directory.
#[derive(Debug)]
pub(crate) struct TabManager {
    mutation_drain: Arc<AsyncRwLock<()>>,
    op_lock: Arc<AsyncMutex<()>>,
    persist_lock: Arc<AsyncMutex<()>>,
    // Lock-free atomic counter so native `on_page_load` never blocks on IPC or filesystem I/O.
    selection_session: Arc<AtomicU64>,
    state: Arc<Mutex<TabState>>,
    #[cfg(test)]
    publish_gate: Arc<Mutex<()>>,
}

impl Default for TabManager {
    fn default() -> Self {
        Self {
            mutation_drain: Arc::default(),
            op_lock: Arc::default(),
            persist_lock: Arc::default(),
            selection_session: Arc::new(AtomicU64::new(SelectionSessionId::default().0)),
            state: Arc::default(),
            #[cfg(test)]
            publish_gate: Arc::default(),
        }
    }
}

impl TabManager {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    pub(crate) fn with_persistence_path(path: PathBuf) -> Self {
        let manager = Self::new();
        manager.set_persistence_path(path);
        manager
    }

    pub(crate) fn set_persistence_path(&self, path: PathBuf) {
        let mut guard = lock_state(&self.state);
        guard.persistence_path = Some(path);
        guard.persistence_error = None;
    }

    pub(crate) fn set_persistence_error(&self, message: String) {
        let mut guard = lock_state(&self.state);
        guard.persistence_path = None;
        guard.persistence_error = Some(message);
    }

    /// Advances the active webview session on native page navigation and
    /// resets per-session revision tracking so delayed IPC calls from an
    /// earlier page cannot affect the newly loaded page.
    pub(crate) fn advance_selection_session(&self) -> SelectionSessionId {
        let next = self.selection_session.fetch_add(1, Ordering::SeqCst) + 1;
        SelectionSessionId(next)
    }

    /// Returns the active webview navigation session without mutating state.
    pub(crate) fn current_selection_session(&self) -> SelectionSessionId {
        SelectionSessionId(self.selection_session.load(Ordering::SeqCst))
    }

    /// Restores previously open tabs on launch without modifying the
    /// persistence file. Opens nothing when `git` is unavailable (AC-007).
    pub(crate) async fn restore(
        &self,
        runner: &Arc<ProcessRunner>,
        repositories: &Arc<RepositoryRegistry>,
    ) -> Result<TabsSnapshot, CommandError> {
        if runner.shell_env().executable(ExecutableKind::Git).is_none() {
            let guard = lock_state(&self.state);
            return Ok(TabsSnapshot {
                tabs: Vec::new(),
                active_tab_id: None,
                revision: guard.snapshot_revision,
            });
        }

        let _op_guard = self.op_lock.lock().await;
        self.restore_locked(runner, repositories, true).await
    }

    async fn restore_locked(
        &self,
        runner: &Arc<ProcessRunner>,
        repositories: &Arc<RepositoryRegistry>,
        surface_persistence_error: bool,
    ) -> Result<TabsSnapshot, CommandError> {
        let (persistence_path, persistence_error) = {
            let guard = lock_state(&self.state);
            if guard.restored {
                return Ok(guard.snapshot());
            }
            (
                guard.persistence_path.clone(),
                guard.persistence_error.clone(),
            )
        };

        let persisted = if let Some(path) = persistence_path {
            spawn_blocking(move || read_persisted_tabs(&path))
                .await
                .map_err(|error| CommandError::internal(format!("Task join error: {error}")))?
        } else {
            if surface_persistence_error && let Some(error) = persistence_error {
                let mut guard = lock_state(&self.state);
                guard.restored = true;
                return Err(CommandError::internal(error));
            }
            None
        };

        let Some(persisted) = persisted else {
            let mut guard = lock_state(&self.state);
            guard.restored = true;
            return Ok(guard.bump_snapshot());
        };

        let runner_clone = Arc::clone(runner);
        let probe_paths = persisted.tabs.clone();
        let probed = spawn_blocking(move || {
            probe_paths
                .into_iter()
                .map(|raw_path| probe_restored_tab(&runner_clone, raw_path))
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|error| CommandError::internal(format!("Task join error: {error}")))?;

        let snapshot = {
            let mut guard = lock_state(&self.state);
            apply_restored_probes(
                &mut guard,
                repositories,
                probed,
                persisted.active_tab.as_deref(),
            )
        };
        for tab in &snapshot.tabs {
            if let TabEntry::Open { repository, .. } = tab {
                repositories.ensure_watching(runner, &repository.id).await;
                repositories.ensure_auto_fetch(runner, &repository.id);
            }
        }
        Ok(snapshot)
    }

    /// Resolves `path` to a git working copy, opens or focuses its tab, and
    /// persists the updated tab list.
    pub(crate) async fn open(
        &self,
        runner: &Arc<ProcessRunner>,
        repositories: &Arc<RepositoryRegistry>,
        path: PathBuf,
    ) -> Result<TabsSnapshot, CommandError> {
        self.open_path(runner, repositories, path, None, None).await
    }

    pub(crate) async fn open_worktree(
        &self,
        runner: &Arc<ProcessRunner>,
        repositories: &Arc<RepositoryRegistry>,
        source: &RepositoryId,
        path: PathBuf,
        expected_common_dir: PathBuf,
        selection_session: SelectionSessionId,
    ) -> Result<TabsSnapshot, CommandError> {
        self.open_path(
            runner,
            repositories,
            path,
            Some(expected_common_dir),
            Some((source.clone(), selection_session)),
        )
        .await
    }

    async fn open_path(
        &self,
        runner: &Arc<ProcessRunner>,
        repositories: &Arc<RepositoryRegistry>,
        path: PathBuf,
        expected_common_dir: Option<PathBuf>,
        source: Option<(RepositoryId, SelectionSessionId)>,
    ) -> Result<TabsSnapshot, CommandError> {
        let (canonical_path, common_git_dir) =
            resolve_open_target(runner, path, expected_common_dir).await?;

        if !lock_state(&self.state).restored {
            let _op_guard = self.op_lock.lock().await;
            self.restore_locked(runner, repositories, false).await?;
        }

        let drain_guard = Arc::clone(&self.mutation_drain).read_owned().await;
        let op_guard = Arc::clone(&self.op_lock).lock_owned().await;
        let persist_lock = Arc::clone(&self.persist_lock);
        let state = Arc::clone(&self.state);
        let repositories = Arc::clone(repositories);
        let runner_for_watch = Arc::clone(runner);
        let selection_counter = Arc::clone(&self.selection_session);
        #[cfg(test)]
        let publish_gate = Arc::clone(&self.publish_gate);

        // Execute inside an owned task so caller cancellation keeps all locks
        // and disk/state updates serialized together.
        tauri::async_runtime::spawn(async move {
            let _drain_guard = drain_guard;
            let _op_guard = op_guard;
            let (source, selection_session) = source.unzip();
            let (slot, replacing, candidate_persisted, persistence_path) = {
                let guard = lock_state(&state);
                let (slot, replacing) =
                    guard.slot_for(&canonical_path, &common_git_dir, source.as_ref())?;
                let mut next_paths: Vec<String> =
                    guard.tabs.iter().map(StoredTab::persisted_path).collect();
                let canonical_string = canonical_path.to_string_lossy().into_owned();
                if let Some(index) = slot {
                    next_paths[index].clone_from(&canonical_string);
                } else {
                    next_paths.push(canonical_string.clone());
                }
                (
                    slot,
                    replacing,
                    PersistedTabs {
                        tabs: next_paths,
                        active_tab: Some(canonical_string),
                    },
                    guard.persistence_path.clone(),
                )
            };

            // Reserve the source through persistence and teardown so queued Git
            // operations can only resume after the old session has been removed.
            let reservation = replacing
                .as_ref()
                .map(|id| repositories.reserve_for_replacement(id))
                .transpose()?;
            let registry = Arc::clone(&repositories);
            let StageCommit::Committed((snapshot, session_id)) = stage_and_commit_with_parts(
                &persist_lock,
                &state,
                &selection_counter,
                #[cfg(test)]
                &publish_gate,
                persistence_path,
                candidate_persisted,
                move |live| selection_session.is_none_or(|session| session == live),
                move |guard, _| {
                    let session = registry
                        .register_repository_paths(canonical_path.clone(), common_git_dir.clone());
                    let id = session.id.clone();
                    (
                        guard.commit_open_tab(slot, canonical_path, common_git_dir, session),
                        id,
                    )
                },
            )
            .await?
            else {
                return Err(CommandError::internal(
                    "The worktree request is from an earlier window session.",
                ));
            };
            if let Some(id) = &replacing {
                close_tab_session(&repositories, id.clone(), Some(session_id.clone())).await;
            }
            drop(reservation);
            repositories
                .ensure_watching(&runner_for_watch, &session_id)
                .await;
            repositories.ensure_auto_fetch(&runner_for_watch, &session_id);
            Ok(snapshot)
        })
        .await
        .map_err(|error| CommandError::internal(format!("Task join error: {error}")))?
    }

    /// Closes a tab (open or not-found), closes any backing repository session,
    /// updates the active tab, and persists the updated tab list.
    pub(crate) async fn close(
        &self,
        repositories: &Arc<RepositoryRegistry>,
        tab_id: &TabId,
        active_tab_id: Option<&TabId>,
        selection_revision: Option<u64>,
        selection_session: Option<SelectionSessionId>,
    ) -> Result<TabsSnapshot, CommandError> {
        let drain_guard = Arc::clone(&self.mutation_drain).read_owned().await;
        let op_guard = Arc::clone(&self.op_lock).lock_owned().await;
        let state = Arc::clone(&self.state);
        let persist_lock = Arc::clone(&self.persist_lock);
        let selection_counter = Arc::clone(&self.selection_session);
        #[cfg(test)]
        let publish_gate = Arc::clone(&self.publish_gate);
        let repositories = Arc::clone(repositories);
        let tab_id = tab_id.clone();
        let active_tab_id = active_tab_id.cloned();

        tauri::async_runtime::spawn(async move {
            let _drain_guard = drain_guard;
            let _op_guard = op_guard;
            let current_session = SelectionSessionId(selection_counter.load(Ordering::SeqCst));
            let (
                index,
                mut next_active_id,
                mut honored_revision,
                mut candidate_persisted,
                persistence_path,
            ) = prepare_close_plan(
                &state,
                &tab_id,
                active_tab_id.as_ref(),
                selection_revision,
                selection_session,
                current_session,
            )?;

            let (closed_repo_id, snapshot) = loop {
                match stage_and_commit_with_parts(
                    &persist_lock,
                    &state,
                    &selection_counter,
                    #[cfg(test)]
                    &publish_gate,
                    persistence_path.clone(),
                    candidate_persisted,
                    move |live_session| {
                        honored_revision.is_none() || selection_session == Some(live_session)
                    },
                    move |guard, live_session| {
                        commit_closed_tab(
                            guard,
                            index,
                            next_active_id.as_ref(),
                            honored_revision,
                            selection_session,
                            live_session,
                        )
                    },
                )
                .await?
                {
                    StageCommit::Committed(committed) => break committed,
                    StageCommit::Invalidated => {
                        honored_revision = None;
                        let guard = lock_state(&state);
                        let remaining: Vec<&StoredTab> = guard
                            .tabs
                            .iter()
                            .enumerate()
                            .filter_map(|(i, tab)| (i != index).then_some(tab))
                            .collect();
                        next_active_id = close_next_active_id(
                            &remaining,
                            index,
                            &tab_id,
                            guard.active_tab_id.clone(),
                        );
                        candidate_persisted =
                            persisted_tabs_for_slice(&remaining, next_active_id.as_ref());
                    }
                }
            };

            if let Some(repo_id) = closed_repo_id {
                close_tab_session(&repositories, repo_id, None).await;
            }

            Ok(snapshot)
        })
        .await
        .map_err(|error| CommandError::internal(format!("Task join error: {error}")))?
    }

    /// Focuses an existing tab and persists the active selection.
    pub(crate) async fn set_active(
        &self,
        tab_id: &TabId,
        selection_revision: Option<u64>,
        selection_session: Option<SelectionSessionId>,
    ) -> Result<TabsSnapshot, CommandError> {
        let drain_guard = Arc::clone(&self.mutation_drain).read_owned().await;
        let op_guard = Arc::clone(&self.op_lock).lock_owned().await;
        let state = Arc::clone(&self.state);
        let persist_lock = Arc::clone(&self.persist_lock);
        let selection_counter = Arc::clone(&self.selection_session);
        #[cfg(test)]
        let publish_gate = Arc::clone(&self.publish_gate);
        let owned_tab_id = tab_id.clone();

        tauri::async_runtime::spawn(async move {
            let _drain_guard = drain_guard;
            let _op_guard = op_guard;
            let (candidate_persisted, persistence_path) = {
                let guard = lock_state(&state);
                let current_session = SelectionSessionId(selection_counter.load(Ordering::SeqCst));
                if !selection_session_allowed(
                    selection_revision,
                    selection_session,
                    current_session,
                ) {
                    return Ok(guard.snapshot());
                }
                if selection_revision
                    .is_some_and(|rev| rev <= guard.last_revision_for_session(current_session))
                {
                    return Ok(guard.snapshot());
                }
                let Some(target) = guard.tabs.iter().find(|tab| tab.id() == &owned_tab_id) else {
                    return Err(CommandError::internal(format!(
                        "Tab `{owned_tab_id}` is not open."
                    )));
                };
                let persisted = PersistedTabs {
                    tabs: guard.tabs.iter().map(StoredTab::persisted_path).collect(),
                    active_tab: Some(target.persisted_path()),
                };
                (persisted, guard.persistence_path.clone())
            };

            let commit_tab_id = owned_tab_id;
            match stage_and_commit_with_parts(
                &persist_lock,
                &state,
                &selection_counter,
                #[cfg(test)]
                &publish_gate,
                persistence_path,
                candidate_persisted,
                move |live_session| {
                    selection_session_allowed(selection_revision, selection_session, live_session)
                },
                move |guard, live_session| {
                    guard.active_tab_id = Some(commit_tab_id);
                    if let Some(rev) = selection_revision
                        && selection_session == Some(live_session)
                    {
                        guard.record_selection_revision(live_session, rev);
                    }
                    guard.restored = true;
                    guard.bump_snapshot()
                },
            )
            .await?
            {
                StageCommit::Committed(snapshot) => Ok(snapshot),
                StageCommit::Invalidated => Ok(lock_state(&state).snapshot()),
            }
        })
        .await
        .map_err(|error| CommandError::internal(format!("Task join error: {error}")))?
    }

    /// Waits for any queued or in-flight tab mutations and `tabs.json` writes
    /// to finish before exit without blocking on repository discovery probes
    /// during `restore`.
    pub(crate) async fn flush(&self) {
        let _drain = self.mutation_drain.write().await;
        let _persist = self.persist_lock.lock().await;
    }
}

enum StageCommit<T> {
    Committed(T),
    Invalidated,
}

type ClosePlan = (
    usize,
    Option<TabId>,
    Option<u64>,
    PersistedTabs,
    Option<PathBuf>,
);

fn prepare_close_plan(
    state: &Arc<Mutex<TabState>>,
    tab_id: &TabId,
    active_tab_id: Option<&TabId>,
    selection_revision: Option<u64>,
    selection_session: Option<SelectionSessionId>,
    current_session: SelectionSessionId,
) -> Result<ClosePlan, CommandError> {
    let guard = lock_state(state);
    let Some(index) = guard.tabs.iter().position(|tab| tab.id() == tab_id) else {
        return Err(CommandError::internal(format!(
            "Tab `{tab_id}` is not open."
        )));
    };
    let remaining: Vec<&StoredTab> = guard
        .tabs
        .iter()
        .enumerate()
        .filter_map(|(i, tab)| (i != index).then_some(tab))
        .collect();
    let session_matches = selection_session == Some(current_session);
    let (effective_active_id, honored_revision) = if session_matches
        && let Some(rev) = selection_revision
        && rev > guard.last_revision_for_session(current_session)
        && let Some(pending_id) = active_tab_id
        && guard.tabs.iter().any(|tab| tab.id() == pending_id)
    {
        (Some(pending_id.clone()), Some(rev))
    } else {
        (guard.active_tab_id.clone(), None)
    };
    let next_active_id = close_next_active_id(&remaining, index, tab_id, effective_active_id);
    let persisted = persisted_tabs_for_slice(&remaining, next_active_id.as_ref());
    Ok((
        index,
        next_active_id,
        honored_revision,
        persisted,
        guard.persistence_path.clone(),
    ))
}

#[cfg_attr(
    test,
    expect(
        clippy::too_many_arguments,
        reason = "test publish_gate handle keeps cancellation tests deterministic"
    )
)]
async fn stage_and_commit_with_parts<T, Validate, Commit>(
    persist_lock: &Arc<AsyncMutex<()>>,
    state: &Arc<Mutex<TabState>>,
    live_session: &Arc<AtomicU64>,
    #[cfg(test)] publish_gate: &Arc<Mutex<()>>,
    persistence_path: Option<PathBuf>,
    candidate_persisted: PersistedTabs,
    validate: Validate,
    commit: Commit,
) -> Result<StageCommit<T>, CommandError>
where
    T: Send + 'static,
    Validate: Fn(SelectionSessionId) -> bool + Send + 'static,
    Commit: FnOnce(&mut TabState, SelectionSessionId) -> T + Send + 'static,
{
    let live_session = Arc::clone(live_session);
    let Some(path) = persistence_path else {
        let current_session = SelectionSessionId(live_session.load(Ordering::SeqCst));
        if !validate(current_session) {
            return Ok(StageCommit::Invalidated);
        }
        let mut guard = lock_state(state);
        return Ok(StageCommit::Committed(commit(&mut guard, current_session)));
    };

    let _persist_guard = persist_lock.lock().await;
    let state = Arc::clone(state);
    #[cfg(test)]
    let publish_gate = Arc::clone(publish_gate);
    let display_path = path.display().to_string();
    spawn_blocking(move || -> Result<StageCommit<T>, std::io::Error> {
        let temp_path = stage_persisted_tabs(&path, &candidate_persisted)?;
        #[cfg(test)]
        {
            let _gate = publish_gate.lock().unwrap_or_else(PoisonError::into_inner);
        }
        let pre_publish_session = SelectionSessionId(live_session.load(Ordering::SeqCst));
        if !validate(pre_publish_session) {
            let _ = fs::remove_file(&temp_path);
            return Ok(StageCommit::Invalidated);
        }
        if let Err(error) = fs::rename(&temp_path, &path) {
            let _ = fs::remove_file(&temp_path);
            return Err(error);
        }

        let mut guard = lock_state(&state);
        Ok(StageCommit::Committed(commit(
            &mut guard,
            pre_publish_session,
        )))
    })
    .await
    .map_err(|error| CommandError::internal(format!("Task join error: {error}")))?
    .map_err(|error| {
        CommandError::internal(format!(
            "Failed to save open tabs to `{display_path}`: {error}"
        ))
    })
}

fn lock_state(mutex: &Mutex<TabState>) -> MutexGuard<'_, TabState> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn commit_closed_tab(
    guard: &mut TabState,
    index: usize,
    next_active_id: Option<&TabId>,
    honored_revision: Option<u64>,
    selection_session: Option<SelectionSessionId>,
    live_session: SelectionSessionId,
) -> (Option<RepositoryId>, TabsSnapshot) {
    let removed = guard.tabs.remove(index);
    let closed_repo_id = match removed {
        StoredTab::Open { repository, .. } => Some(repository.id),
        StoredTab::NotFound { .. } => None,
    };
    guard.active_tab_id = next_active_id.cloned();
    if let Some(rev) = honored_revision
        && selection_session == Some(live_session)
    {
        guard.record_selection_revision(live_session, rev);
    }
    guard.restored = true;
    (closed_repo_id, guard.bump_snapshot())
}

fn selection_session_allowed(
    selection_revision: Option<u64>,
    selection_session: Option<SelectionSessionId>,
    current_session: SelectionSessionId,
) -> bool {
    if selection_revision.is_some() {
        selection_session == Some(current_session)
    } else {
        selection_session.is_none_or(|session| session == current_session)
    }
}

fn close_next_active_id(
    remaining: &[&StoredTab],
    removed_index: usize,
    closed_tab_id: &TabId,
    effective_active_id: Option<TabId>,
) -> Option<TabId> {
    if effective_active_id.as_ref() == Some(closed_tab_id) {
        remaining
            .get(removed_index)
            .or_else(|| {
                removed_index
                    .checked_sub(1)
                    .and_then(|prev| remaining.get(prev))
            })
            .map(|tab| (*tab).id().clone())
    } else {
        effective_active_id
    }
}

fn persisted_tabs_for_slice(tabs: &[&StoredTab], active_tab_id: Option<&TabId>) -> PersistedTabs {
    let active_tab = active_tab_id.and_then(|active_id| {
        tabs.iter()
            .find(|tab| tab.id() == active_id)
            .map(|tab| tab.persisted_path())
    });
    PersistedTabs {
        tabs: tabs.iter().map(|tab| tab.persisted_path()).collect(),
        active_tab,
    }
}

enum RestoredProbe {
    Open {
        raw_path: String,
        canonical_path: PathBuf,
        common_git_dir: PathBuf,
    },
    NotFound {
        raw_path: String,
        name: String,
        reason: String,
    },
}

fn apply_restored_probes(
    guard: &mut TabState,
    repositories: &RepositoryRegistry,
    probed: Vec<RestoredProbe>,
    active_raw: Option<&str>,
) -> TabsSnapshot {
    guard.tabs.clear();
    guard.active_tab_id = None;

    let mut seen_canonical = HashSet::new();
    let mut seen_missing = HashSet::new();
    let mut active_tab_id: Option<TabId> = None;

    for entry in probed {
        match entry {
            RestoredProbe::Open {
                raw_path,
                canonical_path,
                common_git_dir,
            } => {
                if !seen_canonical.insert(canonical_path.clone()) {
                    if active_raw == Some(raw_path.as_str())
                        && let Some(existing) = guard.tabs.iter().find(|tab| {
                            matches!(
                                tab,
                                StoredTab::Open { canonical_path: existing_path, .. }
                                    if existing_path == &canonical_path
                            )
                        })
                    {
                        active_tab_id = Some(existing.id().clone());
                    }
                    continue;
                }

                let session = repositories
                    .register_repository_paths(canonical_path.clone(), common_git_dir.clone());
                let id = guard.next_tab_id();
                if active_raw == Some(raw_path.as_str())
                    || active_raw.is_some_and(|active| Path::new(active) == canonical_path)
                {
                    active_tab_id = Some(id.clone());
                }
                guard.tabs.push(StoredTab::Open {
                    id,
                    repository: session,
                    canonical_path,
                    common_git_dir,
                });
            }
            RestoredProbe::NotFound {
                raw_path,
                name,
                reason,
            } => {
                if !seen_missing.insert(raw_path.clone()) {
                    continue;
                }
                let id = guard.next_tab_id();
                if active_raw == Some(raw_path.as_str()) {
                    active_tab_id = Some(id.clone());
                }
                guard.tabs.push(StoredTab::NotFound {
                    id,
                    name,
                    reason,
                    path: raw_path,
                });
            }
        }
    }

    guard.active_tab_id = active_tab_id.or_else(|| guard.tabs.first().map(|tab| tab.id().clone()));
    guard.restored = true;
    guard.bump_snapshot()
}

fn probe_restored_tab(runner: &ProcessRunner, raw_path: String) -> RestoredProbe {
    let probe = Path::new(&raw_path);
    let name = display_name_for_path(probe);
    let Ok(canonical_probe) = fs::canonicalize(probe) else {
        return RestoredProbe::NotFound {
            name,
            reason: missing_path_reason(probe),
            raw_path,
        };
    };
    let (resolved_root, common_git_dir) = match runner.resolve_working_copy_paths(&canonical_probe)
    {
        Ok(paths) => paths,
        Err(error) => {
            return RestoredProbe::NotFound {
                name,
                reason: missing_git_reason(&canonical_probe, &error),
                raw_path,
            };
        }
    };

    if resolved_root != canonical_probe {
        return RestoredProbe::NotFound {
            name,
            reason: "Folder is no longer a git repository root.".to_owned(),
            raw_path,
        };
    }

    RestoredProbe::Open {
        raw_path,
        canonical_path: resolved_root,
        common_git_dir,
    }
}

fn missing_path_reason(path: &Path) -> String {
    if !path.exists() {
        "Folder no longer exists.".to_owned()
    } else if !path.is_dir() {
        "Path is no longer a folder.".to_owned()
    } else {
        "Folder could not be accessed.".to_owned()
    }
}

fn missing_git_reason(path: &Path, error: &CommandError) -> String {
    if !path.exists() {
        return "Folder no longer exists.".to_owned();
    }
    if !path.is_dir() {
        return "Path is no longer a folder.".to_owned();
    }
    if error.output.is_empty() {
        error.message.clone()
    } else {
        error.output.clone()
    }
}

fn read_persisted_tabs(path: &Path) -> Option<PersistedTabs> {
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn stage_persisted_tabs(path: &Path, data: &PersistedTabs) -> Result<PathBuf, std::io::Error> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }

    let mut payload = serde_json::to_vec_pretty(data).map_err(std::io::Error::other)?;
    payload.push(b'\n');

    let counter = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("tabs.json");
    let temp_path = path.with_file_name(format!(".{file_name}.tmp.{pid}.{counter}"));

    let write_result = (|| -> Result<(), std::io::Error> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;
        file.write_all(&payload)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }

    Ok(temp_path)
}

// Closing joins the watcher and auto-fetch threads and may wait for Git to exit.
async fn close_tab_session(
    repositories: &Arc<RepositoryRegistry>,
    id: RepositoryId,
    replacement: Option<RepositoryId>,
) {
    let registry = Arc::clone(repositories);
    let _ = spawn_blocking(move || registry.close_session(&id, replacement.as_ref())).await;
}

#[cfg(test)]
fn write_persisted_tabs(path: &Path, data: &PersistedTabs) -> Result<(), std::io::Error> {
    let temp_path = stage_persisted_tabs(path, data)?;
    if let Err(error) = fs::rename(&temp_path, path) {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::GitRunMode;
    use crate::repositories::events::{
        OperationFinishedEvent, OperationStartedEvent, RepositoryChangedEvent, RepositoryEventSink,
    };
    use crate::shell_env::{PathSource, ResolvedExecutables, ShellEnv};
    use std::os::unix::fs::{PermissionsExt, symlink};
    use tempfile::TempDir;

    fn real_git_runner() -> Arc<ProcessRunner> {
        let env = ShellEnv::detect();
        assert!(
            env.executable(ExecutableKind::Git).is_some(),
            "system must have git installed for integration tests"
        );
        Arc::new(ProcessRunner::new(Arc::new(env)))
    }

    fn init_repo(runner: &ProcessRunner, dir: &Path) {
        fs::create_dir_all(dir).expect("create repo dir");
        runner
            .run_git(dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        fs::write(dir.join("README.md"), "hello\n").expect("write file");
        runner
            .run_git(dir, GitRunMode::Mutation, ["add", "README.md"])
            .expect("git add");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                [
                    "-c",
                    "user.email=canopy@example.com",
                    "-c",
                    "user.name=Canopy Test",
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "-m",
                    "initial",
                ],
            )
            .expect("git commit");
    }

    #[test]
    fn persists_and_restores_tab_order_and_active_tab() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("app-data").join("tabs.json");
            let repo_a = temp.path().join("alpha");
            let repo_b = temp.path().join("beta");
            let repo_c = temp.path().join("gamma");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            init_repo(&runner, &repo_c);

            let first_repos = Arc::new(RepositoryRegistry::new());
            let first_manager = TabManager::with_persistence_path(tabs_file.clone());
            first_manager
                .open(&runner, &first_repos, repo_a.clone())
                .await
                .expect("open alpha");
            let after_b = first_manager
                .open(&runner, &first_repos, repo_b.clone())
                .await
                .expect("open beta");
            let beta_id = after_b.active_tab_id.clone().expect("beta active");
            first_manager
                .open(&runner, &first_repos, repo_c.clone())
                .await
                .expect("open gamma");
            first_manager
                .set_active(&beta_id, None, None)
                .await
                .expect("focus beta");

            // Relaunch with a fresh registry and TabManager.
            let relaunched_repos = Arc::new(RepositoryRegistry::new());
            let relaunched_manager = TabManager::with_persistence_path(tabs_file);
            let restored = relaunched_manager
                .restore(&runner, &relaunched_repos)
                .await
                .expect("restore tabs");

            let names: Vec<&str> = restored
                .tabs
                .iter()
                .map(|entry| match entry {
                    TabEntry::Open { repository, .. } => repository.name.as_str(),
                    TabEntry::NotFound { name, .. } => name.as_str(),
                })
                .collect();
            assert_eq!(names, vec!["alpha", "beta", "gamma"]);

            let active_name = restored.tabs.iter().find_map(|entry| match entry {
                TabEntry::Open { id, repository }
                    if Some(id) == restored.active_tab_id.as_ref() =>
                {
                    Some(repository.name.as_str())
                }
                _ => None,
            });
            assert_eq!(active_name, Some("beta"));
            assert_eq!(relaunched_repos.list().len(), 3);
        });
    }

    #[test]
    fn persisted_json_contains_only_tabs_and_active_tab() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            init_repo(&runner, &repo_a);

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(tabs_file.clone());
            manager
                .open(&runner, &repos, repo_a.clone())
                .await
                .expect("open repo-a");

            let raw: serde_json::Value =
                serde_json::from_str(&fs::read_to_string(&tabs_file).expect("read tabs.json"))
                    .expect("parse tabs.json");
            let obj = raw.as_object().expect("json object");
            let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
            keys.sort_unstable();
            assert_eq!(keys, vec!["activeTab", "tabs"]);
            let expected_canonical = fs::canonicalize(&repo_a)
                .expect("canonicalize")
                .to_string_lossy()
                .into_owned();
            assert_eq!(obj["tabs"], serde_json::json!([expected_canonical]));
            assert_eq!(obj["activeTab"], serde_json::json!(expected_canonical));
        });
    }

    #[test]
    fn starts_empty_on_corrupt_or_unreadable_file_and_replaces_on_next_change() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let repo_a = temp.path().join("repo-a");
            init_repo(&runner, &repo_a);

            // 1. Corrupt JSON syntax.
            let corrupt_file = temp.path().join("corrupt.json");
            fs::write(&corrupt_file, "{not valid json").expect("write corrupt");
            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(corrupt_file.clone());
            let restored = manager.restore(&runner, &repos).await.expect("restore");
            assert_eq!(restored.tabs, Vec::new());
            assert_eq!(restored.active_tab_id, None);
            assert_eq!(
                fs::read_to_string(&corrupt_file).expect("read unchanged"),
                "{not valid json"
            );

            // Next tab change replaces the corrupt file.
            manager
                .open(&runner, &repos, repo_a.clone())
                .await
                .expect("open after corrupt");
            let parsed: PersistedTabs =
                serde_json::from_str(&fs::read_to_string(&corrupt_file).expect("read replaced"))
                    .expect("valid persisted json");
            assert_eq!(parsed.tabs.len(), 1);

            // 2. Wrong JSON shape (unknown field / wrong types).
            let wrong_shape_file = temp.path().join("wrong-shape.json");
            fs::write(&wrong_shape_file, r#"{"tabs": ["/tmp/x"], "extra": true}"#)
                .expect("write wrong shape");
            let manager_shape = TabManager::with_persistence_path(wrong_shape_file);
            let restored_shape = manager_shape
                .restore(&runner, &Arc::new(RepositoryRegistry::new()))
                .await
                .expect("restore wrong shape");
            assert_eq!(restored_shape.tabs, Vec::new());

            // 3. Unreadable file (0o000 permissions).
            let unreadable_file = temp.path().join("unreadable.json");
            fs::write(&unreadable_file, r#"{"tabs": [], "activeTab": null}"#).expect("write");
            let mut perms = fs::metadata(&unreadable_file).expect("stat").permissions();
            perms.set_mode(0o000);
            fs::set_permissions(&unreadable_file, perms).expect("chmod 000");

            let unreadable_repos = Arc::new(RepositoryRegistry::new());
            let unreadable_manager = TabManager::with_persistence_path(unreadable_file.clone());
            let restored_unreadable = unreadable_manager
                .restore(&runner, &unreadable_repos)
                .await
                .expect("restore unreadable");
            assert_eq!(restored_unreadable.tabs, Vec::new());

            unreadable_manager
                .open(&runner, &unreadable_repos, repo_a)
                .await
                .expect("open replaces unreadable file");
            let replaced: PersistedTabs = serde_json::from_str(
                &fs::read_to_string(&unreadable_file).expect("replaced file is readable"),
            )
            .expect("parse replaced");
            assert_eq!(replaced.tabs.len(), 1);
        });
    }

    #[test]
    fn restores_missing_or_non_repo_tab_as_not_found_while_other_tabs_open() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_valid = temp.path().join("valid-repo");
            let repo_deleted = temp.path().join("deleted-repo");
            let repo_uninitialized = temp.path().join("no-git-repo");
            init_repo(&runner, &repo_valid);
            init_repo(&runner, &repo_deleted);
            init_repo(&runner, &repo_uninitialized);

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(tabs_file.clone());
            manager
                .open(&runner, &repos, repo_deleted.clone())
                .await
                .expect("open deleted");
            manager
                .open(&runner, &repos, repo_valid.clone())
                .await
                .expect("open valid");
            manager
                .open(&runner, &repos, repo_uninitialized.clone())
                .await
                .expect("open uninit");

            // Delete one folder and strip `.git` from the other before relaunch.
            fs::remove_dir_all(&repo_deleted).expect("delete dir");
            fs::remove_dir_all(repo_uninitialized.join(".git")).expect("remove .git");

            let relaunch_repos = Arc::new(RepositoryRegistry::new());
            let relaunch_manager = TabManager::with_persistence_path(tabs_file.clone());
            let restored = relaunch_manager
                .restore(&runner, &relaunch_repos)
                .await
                .expect("restore mixed");

            assert_eq!(restored.tabs.len(), 3);
            assert!(matches!(
                &restored.tabs[0],
                TabEntry::NotFound { name, path, reason, .. }
                    if name == "deleted-repo"
                        && path.ends_with("deleted-repo")
                        && reason == "Folder no longer exists."
            ));
            assert!(matches!(
                &restored.tabs[1],
                TabEntry::Open { repository, .. } if repository.name == "valid-repo"
            ));
            assert!(matches!(
                &restored.tabs[2],
                TabEntry::NotFound { name, path, .. }
                    if name == "no-git-repo" && path.ends_with("no-git-repo")
            ));

            // Closing the not-found tab removes it cleanly without failing.
            let missing_id = match &restored.tabs[0] {
                TabEntry::NotFound { id, .. } => id.clone(),
                TabEntry::Open { .. } => unreachable!("expected NotFound"),
            };
            let after_close = relaunch_manager
                .close(&relaunch_repos, &missing_id, None, None, None)
                .await
                .expect("close not-found tab");
            assert_eq!(after_close.tabs.len(), 2);
            assert_eq!(relaunch_repos.list().len(), 1);
        });
    }

    #[test]
    fn opening_non_repository_returns_error_naming_folder_and_leaves_tabs_unchanged() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            let plain_dir = temp.path().join("plain-folder");
            init_repo(&runner, &repo_a);
            fs::create_dir_all(&plain_dir).expect("create plain folder");

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(tabs_file.clone());
            let before = manager
                .open(&runner, &repos, repo_a)
                .await
                .expect("open repo-a");

            let err = manager
                .open(&runner, &repos, plain_dir.clone())
                .await
                .expect_err("non-git folder must fail");
            assert!(err.message.contains(&plain_dir.display().to_string()));
            assert_ne!(err.output, "");

            let snapshot = manager.restore(&runner, &repos).await.expect("snapshot");
            assert_eq!(snapshot, before);
            assert_eq!(repos.list().len(), 1);
        });
    }

    #[test]
    fn opening_same_working_copy_by_root_nested_dir_or_symlink_focuses_existing_tab() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let repo_a = temp.path().join("repo-a");
            let nested_a = repo_a.join("src").join("nested");
            let repo_b = temp.path().join("repo-b");
            let link_a = temp.path().join("repo-a-symlink");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            fs::create_dir_all(&nested_a).expect("create nested");
            symlink(&repo_a, &link_a).expect("create symlink");

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::new();
            let first = manager
                .open(&runner, &repos, repo_a)
                .await
                .expect("open repo-a");
            let tab_a_id = first.active_tab_id.clone().expect("tab a");

            let after_b = manager
                .open(&runner, &repos, repo_b)
                .await
                .expect("open repo-b");
            assert_eq!(after_b.tabs.len(), 2);
            assert_ne!(after_b.active_tab_id.as_ref(), Some(&tab_a_id));

            let after_nested = manager
                .open(&runner, &repos, nested_a)
                .await
                .expect("open nested");
            assert_eq!(after_nested.tabs.len(), 2);
            assert_eq!(after_nested.active_tab_id.as_ref(), Some(&tab_a_id));

            manager
                .set_active(&after_b.active_tab_id.expect("tab b"), None, None)
                .await
                .expect("focus b");

            let after_link = manager
                .open(&runner, &repos, link_a)
                .await
                .expect("open symlink");
            assert_eq!(after_link.tabs.len(), 2);
            assert_eq!(after_link.active_tab_id.as_ref(), Some(&tab_a_id));
        });
    }

    fn add_linked_worktree(runner: &ProcessRunner, repo: &Path, name: &str) -> PathBuf {
        runner
            .run_git(
                repo,
                GitRunMode::Mutation,
                ["worktree", "add", "--detach", name],
            )
            .expect("add worktree");
        fs::canonicalize(repo.join(name)).expect("canonical worktree")
    }

    fn active_repository(snapshot: &TabsSnapshot) -> &RepositorySession {
        snapshot
            .tabs
            .iter()
            .find_map(|tab| match tab {
                TabEntry::Open { id, repository }
                    if Some(id) == snapshot.active_tab_id.as_ref() =>
                {
                    Some(repository)
                }
                TabEntry::Open { .. } | TabEntry::NotFound { .. } => None,
            })
            .expect("active open tab")
    }

    struct SilentEventSink;

    impl RepositoryEventSink for SilentEventSink {
        fn emit_repository_changed(&self, _payload: &RepositoryChangedEvent) {}
        fn emit_operation_started(&self, _payload: &OperationStartedEvent) {}
        fn emit_operation_finished(&self, _payload: &OperationFinishedEvent) {}
    }

    #[test]
    fn opening_a_linked_worktree_of_an_open_repository_switches_its_tab() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let repo_a = temp.path().join("repo-a");
            let repo_b = temp.path().join("repo-b");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            let linked = add_linked_worktree(&runner, &repo_a, "linked");

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::new();
            let after_a = manager
                .open(&runner, &repos, repo_a)
                .await
                .expect("open repo-a");
            let tab_a = after_a.active_tab_id.clone().expect("tab a");
            let session_a = active_repository(&after_a).id.clone();
            manager
                .open(&runner, &repos, repo_b)
                .await
                .expect("open repo-b");

            let switched = manager
                .open(&runner, &repos, linked.clone())
                .await
                .expect("open linked worktree");
            assert_eq!(switched.tabs.len(), 2);
            assert_eq!(switched.active_tab_id.as_ref(), Some(&tab_a));
            let worktree = active_repository(&switched);
            assert_eq!(repos.path_for(&worktree.id).expect("path"), linked);
            assert!(repos.path_for(&session_a).is_err());
            assert_eq!(repos.list().len(), 2);
        });
    }

    #[test]
    fn opening_an_unrelated_repository_adds_a_tab() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let repo_a = temp.path().join("repo-a");
            let repo_b = temp.path().join("repo-b");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            let linked = add_linked_worktree(&runner, &repo_a, "linked");

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::new();
            let after_linked = manager
                .open(&runner, &repos, linked)
                .await
                .expect("open linked worktree");
            let after_b = manager
                .open(&runner, &repos, repo_b)
                .await
                .expect("open repo-b");
            assert_eq!(after_b.tabs.len(), 2);
            assert_ne!(after_b.active_tab_id, after_linked.active_tab_id);
            assert_eq!(repos.list().len(), 2);
        });
    }

    #[test]
    fn a_running_operation_refuses_opening_a_worktree_of_its_repository() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let repo_a = temp.path().join("repo-a");
            init_repo(&runner, &repo_a);
            let linked = add_linked_worktree(&runner, &repo_a, "linked");

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::new();
            let before = manager
                .open(&runner, &repos, repo_a)
                .await
                .expect("open repo-a");
            let id = active_repository(&before).id.clone();

            let (started, wait_started) = std::sync::mpsc::channel();
            let (release, wait_release) = std::sync::mpsc::channel::<()>();
            let push = tauri::async_runtime::spawn({
                let repos = Arc::clone(&repos);
                let id = id.clone();
                let sink: Arc<dyn RepositoryEventSink> = Arc::new(SilentEventSink);
                async move {
                    repos
                        .run_mutating_operation(&id, "push", &sink, move |_| {
                            started.send(()).expect("announce start");
                            wait_release.recv().expect("wait for release");
                            Ok(())
                        })
                        .await
                }
            });
            wait_started.recv().expect("push started");

            let refused = manager
                .open(&runner, &repos, linked)
                .await
                .expect_err("push is running");
            assert!(refused.message.contains("while push is running"));
            assert_eq!(
                manager.restore(&runner, &repos).await.expect("snapshot"),
                before
            );
            assert!(repos.path_for(&id).is_ok());

            release.send(()).expect("release push");
            push.await.expect("join push").expect("push succeeds");
        });
    }

    #[test]
    fn closing_open_tab_updates_active_tab_registry_and_persistence() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            let repo_b = temp.path().join("repo-b");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(tabs_file.clone());
            let after_a = manager
                .open(&runner, &repos, repo_a)
                .await
                .expect("open repo-a");
            let tab_a = after_a.active_tab_id.expect("tab a");
            let after_b = manager
                .open(&runner, &repos, repo_b)
                .await
                .expect("open repo-b");
            let tab_b = after_b.active_tab_id.expect("tab b");
            assert_eq!(repos.list().len(), 2);

            let after_close = manager
                .close(&repos, &tab_b, None, None, None)
                .await
                .expect("close repo-b");
            assert_eq!(after_close.tabs.len(), 1);
            assert_eq!(after_close.active_tab_id, Some(tab_a.clone()));
            assert_eq!(repos.list().len(), 1);

            let persisted: PersistedTabs =
                serde_json::from_str(&fs::read_to_string(&tabs_file).expect("read tabs.json"))
                    .expect("parse");
            assert_eq!(persisted.tabs.len(), 1);

            let empty = manager
                .close(&repos, &tab_a, None, None, None)
                .await
                .expect("close repo-a");
            assert_eq!(empty.tabs, Vec::new());
            assert_eq!(empty.active_tab_id, None);
            assert_eq!(repos.list(), Vec::new());
        });
    }

    #[test]
    fn restore_opens_nothing_when_git_is_missing() {
        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            init_repo(&real_git_runner(), &repo_a);

            let initial = PersistedTabs {
                tabs: vec![repo_a.to_string_lossy().into_owned()],
                active_tab: Some(repo_a.to_string_lossy().into_owned()),
            };
            write_persisted_tabs(&tabs_file, &initial).expect("seed tabs.json");

            let no_git_env = ShellEnv::with_executables(
                temp.path().as_os_str().to_os_string(),
                PathSource::InheritedFallback,
                ResolvedExecutables {
                    git: None,
                    gh: None,
                    paradev: None,
                },
            );
            let runner = Arc::new(ProcessRunner::new(Arc::new(no_git_env)));
            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(tabs_file.clone());

            let restored = manager
                .restore(&runner, &repos)
                .await
                .expect("restore without git");
            assert_eq!(restored.tabs, Vec::new());
            assert_eq!(restored.active_tab_id, None);
            assert_eq!(repos.list(), Vec::new());
            // Preserves tabs.json for when git is installed and relaunched.
            assert!(read_persisted_tabs(&tabs_file).is_some());
        });
    }

    #[test]
    fn restores_nested_repo_whose_git_was_removed_as_not_found_even_inside_parent_repo() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let parent_repo = temp.path().join("parent");
            let nested_repo = parent_repo.join("nested");
            init_repo(&runner, &parent_repo);
            init_repo(&runner, &nested_repo);

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(tabs_file.clone());
            manager
                .open(&runner, &repos, parent_repo)
                .await
                .expect("open parent");
            manager
                .open(&runner, &repos, nested_repo.clone())
                .await
                .expect("open nested");

            // Delete nested repo's `.git` so `git rev-parse --show-toplevel` resolves to parent.
            fs::remove_dir_all(nested_repo.join(".git")).expect("remove nested .git");

            let relaunch_repos = Arc::new(RepositoryRegistry::new());
            let relaunch_manager = TabManager::with_persistence_path(tabs_file);
            let restored = relaunch_manager
                .restore(&runner, &relaunch_repos)
                .await
                .expect("restore");

            assert_eq!(restored.tabs.len(), 2);
            assert!(matches!(
                &restored.tabs[0],
                TabEntry::Open { repository, .. } if repository.name == "parent"
            ));
            assert!(matches!(
                &restored.tabs[1],
                TabEntry::NotFound { name, reason, .. }
                    if name == "nested" && reason == "Folder is no longer a git repository root."
            ));
        });
    }

    #[test]
    fn surfaces_persistence_failure_and_keeps_state_consistent() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let blocking_file = temp.path().join("not-a-dir");
            fs::write(&blocking_file, "file").expect("create regular file");
            let unwritable_tabs_file = blocking_file.join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            init_repo(&runner, &repo_a);

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(unwritable_tabs_file.clone());
            let err = manager
                .open(&runner, &repos, repo_a)
                .await
                .expect_err("unwritable persistence path must return error");

            assert!(err.message.contains("Failed to save open tabs"));
            assert!(
                err.message
                    .contains(&unwritable_tabs_file.display().to_string())
            );
            assert_eq!(repos.list(), Vec::new());
        });
    }

    #[test]
    fn flush_does_not_wait_on_discovery_op_lock() {
        tauri::async_runtime::block_on(async {
            let manager = TabManager::new();
            let _op_guard = manager.op_lock.lock().await;
            let mut flush_future = std::pin::pin!(manager.flush());
            let mut context = std::task::Context::from_waker(std::task::Waker::noop());
            assert!(
                flush_future.as_mut().poll(&mut context).is_ready(),
                "flush must complete immediately even while op_lock is held"
            );
        });
    }

    #[test]
    fn flush_waits_for_queued_mutations_until_all_complete() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            let repo_b = temp.path().join("repo-b");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            let canonical_a = fs::canonicalize(&repo_a)
                .expect("canonical a")
                .to_string_lossy()
                .into_owned();

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(tabs_file.clone());
            let after_a = manager
                .open(&runner, &repos, repo_a)
                .await
                .expect("open repo-a");
            let tab_a = after_a.active_tab_id.expect("tab-a");
            manager
                .open(&runner, &repos, repo_b)
                .await
                .expect("open repo-b");

            // Simulate another mutation holding op_lock while switching back to tab-a queues.
            let op_guard = manager.op_lock.lock().await;
            let mut queued_switch = std::pin::pin!(manager.set_active(&tab_a, None, None));
            let mut context = std::task::Context::from_waker(std::task::Waker::noop());
            assert!(
                queued_switch.as_mut().poll(&mut context).is_pending(),
                "set_active should acquire mutation_drain.read() then yield on op_lock"
            );

            let mut flush_future = std::pin::pin!(manager.flush());
            assert!(
                flush_future.as_mut().poll(&mut context).is_pending(),
                "flush must wait while a queued mutation is draining"
            );

            drop(op_guard);
            assert!(
                flush_future.as_mut().poll(&mut context).is_pending(),
                "flush remains blocked until the queued mutation persists and releases its guard"
            );

            queued_switch.await.expect("queued switch succeeds");
            flush_future.await;

            let persisted: PersistedTabs =
                serde_json::from_str(&fs::read_to_string(&tabs_file).expect("read tabs.json"))
                    .expect("parse tabs.json");
            assert_eq!(persisted.active_tab.as_deref(), Some(canonical_a.as_str()));
        });
    }

    #[test]
    fn flush_completes_while_restore_probe_is_pending() {
        use std::os::unix::fs::PermissionsExt;

        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_slow = temp.path().join("repo-slow");
            fs::create_dir_all(&repo_slow).expect("create repo dir");

            let initial = PersistedTabs {
                tabs: vec![repo_slow.to_string_lossy().into_owned()],
                active_tab: Some(repo_slow.to_string_lossy().into_owned()),
            };
            write_persisted_tabs(&tabs_file, &initial).expect("seed tabs.json");

            let probe_started = temp.path().join("probe-started");
            let probe_release = temp.path().join("probe-release");
            let fake_git = temp.path().join("fake-git");
            let script = format!(
                "#!/bin/sh\n: > \"{}\"\ni=0\nwhile [ ! -f \"{}\" ] && [ \"$i\" -lt 500 ]; do\n  /bin/sleep 0.01\n  i=$((i + 1))\ndone\nexit 1\n",
                probe_started.display(),
                probe_release.display()
            );
            fs::write(&fake_git, script).expect("write fake git");
            let mut perms = fs::metadata(&fake_git)
                .expect("stat fake git")
                .permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&fake_git, perms).expect("chmod fake git");

            let path_value =
                std::ffi::OsString::from(format!("{}:/bin:/usr/bin", temp.path().display()));
            let shell_env = ShellEnv::with_executables(
                path_value,
                PathSource::InheritedFallback,
                ResolvedExecutables {
                    git: Some(fake_git),
                    gh: None,
                    paradev: None,
                },
            );
            let runner = Arc::new(ProcessRunner::new(Arc::new(shell_env)));
            let repos = Arc::new(RepositoryRegistry::new());
            let manager = Arc::new(TabManager::with_persistence_path(tabs_file));

            let restore_task = tauri::async_runtime::spawn({
                let manager = Arc::clone(&manager);
                let runner = Arc::clone(&runner);
                let repos = Arc::clone(&repos);
                async move { manager.restore(&runner, &repos).await }
            });

            let mut waited_ticks = 0;
            while !probe_started.exists() && waited_ticks < 300 {
                std::thread::sleep(std::time::Duration::from_millis(10));
                waited_ticks += 1;
            }
            assert!(
                probe_started.exists(),
                "restore must reach the fake git discovery probe"
            );

            let mut flush_future = std::pin::pin!(manager.flush());
            let mut context = std::task::Context::from_waker(std::task::Waker::noop());
            assert!(
                flush_future.as_mut().poll(&mut context).is_ready(),
                "flush must not block while restore is waiting on a discovery probe"
            );

            fs::write(&probe_release, "go").expect("release fake git");
            let restored = restore_task
                .await
                .expect("restore task join")
                .expect("restore result");
            assert_eq!(restored.tabs.len(), 1);
            assert!(matches!(&restored.tabs[0], TabEntry::NotFound { .. }));
        });
    }

    #[test]
    fn stale_selection_revision_does_not_overwrite_newer_active_tab() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            let repo_b = temp.path().join("repo-b");
            let repo_c = temp.path().join("repo-c");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            init_repo(&runner, &repo_c);
            let canonical_c = fs::canonicalize(&repo_c)
                .expect("canonical c")
                .to_string_lossy()
                .into_owned();

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(tabs_file.clone());
            let session = manager.current_selection_session();
            manager
                .open(&runner, &repos, repo_a)
                .await
                .expect("open repo-a");
            let snap_b = manager
                .open(&runner, &repos, repo_b)
                .await
                .expect("open repo-b");
            let tab_b = snap_b.active_tab_id.expect("tab b");
            let snap_c = manager
                .open(&runner, &repos, repo_c)
                .await
                .expect("open repo-c");
            let tab_c = snap_c.active_tab_id.expect("tab c");

            let newer = manager
                .set_active(&tab_c, Some(3), Some(session))
                .await
                .expect("switch to c rev 3");
            assert_eq!(newer.active_tab_id.as_ref(), Some(&tab_c));

            let stale = manager
                .set_active(&tab_b, Some(2), Some(session))
                .await
                .expect("stale switch rev 2 should resolve cleanly");
            assert_eq!(stale, newer);

            let sessionless = manager
                .set_active(&tab_b, Some(4), None)
                .await
                .expect("sessionless revision switch should be ignored");
            assert_eq!(sessionless, newer);

            let persisted: PersistedTabs =
                serde_json::from_str(&fs::read_to_string(&tabs_file).expect("read tabs.json"))
                    .expect("parse");
            assert_eq!(persisted.active_tab.as_deref(), Some(canonical_c.as_str()));
        });
    }

    #[test]
    fn close_honors_pending_selection_and_suppresses_delayed_switches() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            let repo_b = temp.path().join("repo-b");
            let repo_c = temp.path().join("repo-c");
            let repo_d = temp.path().join("repo-d");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            init_repo(&runner, &repo_c);
            init_repo(&runner, &repo_d);
            let canonical_d = fs::canonicalize(&repo_d)
                .expect("canonical d")
                .to_string_lossy()
                .into_owned();

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(tabs_file.clone());
            let session = manager.current_selection_session();
            let snap_a = manager.open(&runner, &repos, repo_a).await.expect("open a");
            let tab_a = snap_a.active_tab_id.expect("tab a");
            let snap_b = manager.open(&runner, &repos, repo_b).await.expect("open b");
            let tab_b = snap_b.active_tab_id.expect("tab b");
            let snap_c = manager.open(&runner, &repos, repo_c).await.expect("open c");
            let tab_c = snap_c.active_tab_id.expect("tab c");
            let snap_d = manager.open(&runner, &repos, repo_d).await.expect("open d");
            let tab_d = snap_d.active_tab_id.expect("tab d");

            manager
                .set_active(&tab_a, Some(1), Some(session))
                .await
                .expect("focus a rev 1");

            // Close C when UI's pending active tab is already C (rev 3) while switches to B (rev 2)
            // and C (rev 3) arrive after close.
            let closed = manager
                .close(&repos, &tab_c, Some(&tab_c), Some(3), Some(session))
                .await
                .expect("close c");
            assert_eq!(closed.tabs.len(), 3);
            assert_eq!(closed.active_tab_id.as_ref(), Some(&tab_d));

            let late_b = manager
                .set_active(&tab_b, Some(2), Some(session))
                .await
                .expect("late switch b ignored cleanly");
            let late_c = manager
                .set_active(&tab_c, Some(3), Some(session))
                .await
                .expect("late switch c to closed tab ignored cleanly");
            assert_eq!(late_b, closed);
            assert_eq!(late_c, closed);

            let persisted: PersistedTabs =
                serde_json::from_str(&fs::read_to_string(&tabs_file).expect("read tabs.json"))
                    .expect("parse");
            assert_eq!(persisted.active_tab.as_deref(), Some(canonical_d.as_str()));
        });
    }

    #[test]
    fn close_does_not_advance_selection_revision_when_hinted_tab_is_missing() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            let repo_b = temp.path().join("repo-b");
            let repo_c = temp.path().join("repo-c");
            let repo_d = temp.path().join("repo-d");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            init_repo(&runner, &repo_c);
            init_repo(&runner, &repo_d);
            let canonical_b = fs::canonicalize(&repo_b)
                .expect("canonical b")
                .to_string_lossy()
                .into_owned();

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(tabs_file.clone());
            let session = manager.current_selection_session();
            let snap_a = manager.open(&runner, &repos, repo_a).await.expect("open a");
            let tab_a = snap_a.active_tab_id.expect("tab a");
            let snap_b = manager.open(&runner, &repos, repo_b).await.expect("open b");
            let tab_b = snap_b.active_tab_id.expect("tab b");
            let snap_c = manager.open(&runner, &repos, repo_c).await.expect("open c");
            let tab_c = snap_c.active_tab_id.expect("tab c");
            let snap_d = manager.open(&runner, &repos, repo_d).await.expect("open d");
            let tab_d = snap_d.active_tab_id.expect("tab d");

            let focused_a = manager
                .set_active(&tab_a, Some(1), Some(session))
                .await
                .expect("focus a rev 1");
            assert_eq!(focused_a.active_tab_id.as_ref(), Some(&tab_a));

            // Close C cleanly with no pending switch, then close D carrying a hint for already-closed C (rev 3).
            manager
                .close(&repos, &tab_c, None, None, Some(session))
                .await
                .expect("close c");
            let after_close_d = manager
                .close(&repos, &tab_d, Some(&tab_c), Some(3), Some(session))
                .await
                .expect("close d with missing hint tab");
            assert_eq!(after_close_d.active_tab_id.as_ref(), Some(&tab_a));

            // Because D's hint for missing C was not honored, a delayed switch to B (rev 2) must still switch from A to B.
            let switched_b = manager
                .set_active(&tab_b, Some(2), Some(session))
                .await
                .expect("delayed switch to b rev 2 succeeds");
            assert_eq!(switched_b.active_tab_id.as_ref(), Some(&tab_b));

            let persisted: PersistedTabs =
                serde_json::from_str(&fs::read_to_string(&tabs_file).expect("read tabs.json"))
                    .expect("parse");
            assert_eq!(persisted.active_tab.as_deref(), Some(canonical_b.as_str()));
        });
    }

    #[test]
    fn delayed_session_read_and_restore_after_navigation_do_not_invalidate_live_session() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            let repo_b = temp.path().join("repo-b");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            let canonical_a = fs::canonicalize(&repo_a)
                .expect("canonical a")
                .to_string_lossy()
                .into_owned();

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(tabs_file.clone());
            let session_1 = manager.current_selection_session();
            let snap_a = manager.open(&runner, &repos, repo_a).await.expect("open a");
            let tab_a = snap_a.active_tab_id.expect("tab a");
            let snap_b = manager.open(&runner, &repos, repo_b).await.expect("open b");
            let tab_b = snap_b.active_tab_id.expect("tab b");

            // Simulate native navigation firing PageLoadEvent::Started BEFORE delayed page-1 reads/restores complete.
            let session_2 = manager.advance_selection_session();
            assert!(session_2 > session_1);

            let late_session_read = manager.current_selection_session();
            assert_eq!(late_session_read, session_2);

            let delayed_old_restore = manager
                .restore(&runner, &repos)
                .await
                .expect("delayed restore still returns current tabs");
            assert_eq!(delayed_old_restore.active_tab_id.as_ref(), Some(&tab_b));

            // A delayed switch with a high revision from session_1 must still be ignored
            // even after the delayed restore ran, and must not raise session_2's revision counter.
            let ignored = manager
                .set_active(&tab_a, Some(99), Some(session_1))
                .await
                .expect("old session switch ignored");
            assert_eq!(ignored.active_tab_id.as_ref(), Some(&tab_b));

            let current_session_switch = manager
                .set_active(&tab_a, Some(2), Some(session_2))
                .await
                .expect("new session rev 2 applies");
            assert_eq!(current_session_switch.active_tab_id.as_ref(), Some(&tab_a));

            let persisted: PersistedTabs =
                serde_json::from_str(&fs::read_to_string(&tabs_file).expect("read tabs.json"))
                    .expect("parse");
            assert_eq!(persisted.active_tab.as_deref(), Some(canonical_a.as_str()));
        });
    }

    #[test]
    fn open_before_restore_preserves_persisted_tabs() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            let repo_b = temp.path().join("repo-b");
            let repo_c = temp.path().join("repo-c");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            init_repo(&runner, &repo_c);

            let first_repos = Arc::new(RepositoryRegistry::new());
            let first_manager = TabManager::with_persistence_path(tabs_file.clone());
            first_manager
                .open(&runner, &first_repos, repo_a.clone())
                .await
                .expect("open repo-a");
            first_manager
                .open(&runner, &first_repos, repo_b.clone())
                .await
                .expect("open repo-b");

            // Simulate opening repo-c on a fresh launch when initial restore hasn't completed.
            let relaunch_repos = Arc::new(RepositoryRegistry::new());
            let relaunch_manager = TabManager::with_persistence_path(tabs_file.clone());
            let opened = relaunch_manager
                .open(&runner, &relaunch_repos, repo_c.clone())
                .await
                .expect("open repo-c before explicit restore");
            let names: Vec<&str> = opened
                .tabs
                .iter()
                .map(|tab| match tab {
                    TabEntry::Open { repository, .. } => repository.name.as_str(),
                    TabEntry::NotFound { name, .. } => name.as_str(),
                })
                .collect();
            assert_eq!(names, vec!["repo-a", "repo-b", "repo-c"]);

            let persisted: PersistedTabs =
                serde_json::from_str(&fs::read_to_string(&tabs_file).expect("read tabs.json"))
                    .expect("parse tabs.json");
            assert_eq!(persisted.tabs.len(), 3);
            assert!(
                persisted
                    .active_tab
                    .as_deref()
                    .is_some_and(|path| path.ends_with("repo-c"))
            );
        });
    }

    #[test]
    fn open_does_not_hold_shutdown_drain_while_restoring_saved_tabs() {
        use std::os::unix::fs::PermissionsExt;

        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_slow = temp.path().join("repo-slow");
            let repo_new = temp.path().join("repo-new");
            fs::create_dir_all(&repo_slow).expect("create slow dir");
            fs::create_dir_all(&repo_new).expect("create new dir");

            let initial = PersistedTabs {
                tabs: vec![repo_slow.to_string_lossy().into_owned()],
                active_tab: Some(repo_slow.to_string_lossy().into_owned()),
            };
            write_persisted_tabs(&tabs_file, &initial).expect("seed tabs.json");

            let probe_started = temp.path().join("probe-started");
            let probe_release = temp.path().join("probe-release");
            let fake_git = temp.path().join("fake-git");
            let script = format!(
                "#!/bin/sh\ncase \"$(pwd -P)\" in\n  */repo-new)\n    pwd -P\n    exit 0\n    ;;\nesac\n: > \"{}\"\ni=0\nwhile [ ! -f \"{}\" ] && [ \"$i\" -lt 500 ]; do\n  /bin/sleep 0.01\n  i=$((i + 1))\ndone\nexit 1\n",
                probe_started.display(),
                probe_release.display()
            );
            fs::write(&fake_git, script).expect("write fake git");
            let mut perms = fs::metadata(&fake_git)
                .expect("stat fake git")
                .permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&fake_git, perms).expect("chmod fake git");

            let path_value =
                std::ffi::OsString::from(format!("{}:/bin:/usr/bin", temp.path().display()));
            let shell_env = ShellEnv::with_executables(
                path_value,
                PathSource::InheritedFallback,
                ResolvedExecutables {
                    git: Some(fake_git),
                    gh: None,
                    paradev: None,
                },
            );
            let runner = Arc::new(ProcessRunner::new(Arc::new(shell_env)));
            let repos = Arc::new(RepositoryRegistry::new());
            let manager = Arc::new(TabManager::with_persistence_path(tabs_file));

            let open_task = tauri::async_runtime::spawn({
                let manager = Arc::clone(&manager);
                let runner = Arc::clone(&runner);
                let repos = Arc::clone(&repos);
                let repo_new = repo_new.clone();
                async move { manager.open(&runner, &repos, repo_new).await }
            });

            let mut waited_ticks = 0;
            while !probe_started.exists() && waited_ticks < 300 {
                std::thread::sleep(std::time::Duration::from_millis(10));
                waited_ticks += 1;
            }
            assert!(
                probe_started.exists(),
                "cold open must reach the saved repository discovery probe"
            );

            let mut flush_future = std::pin::pin!(manager.flush());
            let mut context = std::task::Context::from_waker(std::task::Waker::noop());
            assert!(
                flush_future.as_mut().poll(&mut context).is_ready(),
                "flush must not block on saved-repository discovery during cold open"
            );

            fs::write(&probe_release, "go").expect("release fake git");
            let opened = open_task
                .await
                .expect("open task join")
                .expect("open completes");
            assert_eq!(opened.tabs.len(), 2);
            assert!(matches!(&opened.tabs[0], TabEntry::NotFound { .. }));
            assert!(matches!(&opened.tabs[1], TabEntry::Open { .. }));
        });
    }

    fn has_staged_tab_tmp(dir: &Path) -> bool {
        fs::read_dir(dir)
            .expect("read temp dir")
            .filter_map(Result::ok)
            .any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".tabs.json.tmp.")
            })
    }

    fn wait_for_staged_tab_tmp(dir: &Path) -> bool {
        for _ in 0..200 {
            if has_staged_tab_tmp(dir) {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        false
    }

    #[test]
    fn worktree_switch_reserves_the_source_and_discards_staged_tabs_on_reload() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let source = temp.path().join("source");
            let target = temp.path().join("target");
            init_repo(&runner, &source);
            init_repo(&runner, &target);
            let repos = Arc::new(RepositoryRegistry::new());
            let manager = Arc::new(TabManager::with_persistence_path(tabs_file.clone()));
            let original = manager
                .open(&runner, &repos, source)
                .await
                .expect("open source");
            let persisted = fs::read(&tabs_file).expect("read original");
            let id = &repos.list()[0].id;
            let session = manager.current_selection_session();
            let common_dir = runner.resolve_working_copy_paths(&target).expect("paths").1;
            let gate = manager.publish_gate.lock().expect("pause publish");
            let switch = tauri::async_runtime::spawn({
                let manager = Arc::clone(&manager);
                let repos = Arc::clone(&repos);
                let runner = Arc::clone(&runner);
                let id = id.clone();
                async move {
                    manager
                        .open_worktree(&runner, &repos, &id, target, common_dir, session)
                        .await
                }
            });
            assert!(wait_for_staged_tab_tmp(temp.path()));
            assert!(repos.is_operation_locked(id));
            manager.advance_selection_session();
            drop(gate);
            assert!(switch.await.expect("join switch").is_err());
            assert_eq!(
                manager.restore(&runner, &repos).await.expect("restore"),
                original
            );
            assert_eq!(fs::read(&tabs_file).expect("read after reload"), persisted);
            assert!(repos.path_for(id).is_ok());
            assert!(!repos.is_operation_locked(id));
        });
    }

    #[test]
    fn navigation_during_persist_discards_in_flight_selection_switch_and_hinted_close() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            let repo_b = temp.path().join("repo-b");
            let repo_c = temp.path().join("repo-c");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            init_repo(&runner, &repo_c);
            let canonical_b = fs::canonicalize(&repo_b)
                .expect("canonical b")
                .to_string_lossy()
                .into_owned();
            let canonical_c = fs::canonicalize(&repo_c)
                .expect("canonical c")
                .to_string_lossy()
                .into_owned();

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = Arc::new(TabManager::with_persistence_path(tabs_file.clone()));
            let snap_a = manager.open(&runner, &repos, repo_a).await.expect("open a");
            let tab_a = snap_a.active_tab_id.expect("tab a");
            let snap_b = manager.open(&runner, &repos, repo_b).await.expect("open b");
            let tab_b = snap_b.active_tab_id.expect("tab b");
            let snap_c = manager.open(&runner, &repos, repo_c).await.expect("open c");
            let tab_c = snap_c.active_tab_id.expect("tab c");

            // Active tab is now C. Hold `publish_gate` so the switch stages its temp file and blocks
            // right before session validation + rename.
            let session_1 = manager.current_selection_session();
            let publish_guard = manager
                .publish_gate
                .lock()
                .expect("lock publish gate for switch");
            let switch_task = tauri::async_runtime::spawn({
                let manager = Arc::clone(&manager);
                let tab_a = tab_a.clone();
                async move { manager.set_active(&tab_a, Some(1), Some(session_1)).await }
            });
            assert!(
                wait_for_staged_tab_tmp(temp.path()),
                "switch must stage tabs temp file before gate"
            );

            // Navigation advances session right before publish; staged temp file is discarded without
            // overwriting `tabs.json`.
            let session_2 = manager.advance_selection_session();
            drop(publish_guard);

            let after_switch = switch_task
                .await
                .expect("switch task join")
                .expect("switch completes");
            assert_eq!(after_switch.active_tab_id.as_ref(), Some(&tab_c));
            assert!(
                !has_staged_tab_tmp(temp.path()),
                "discarded staged temp file must be cleaned up"
            );
            let persisted_after_switch: PersistedTabs =
                serde_json::from_str(&fs::read_to_string(&tabs_file).expect("read tabs.json"))
                    .expect("parse");
            assert_eq!(
                persisted_after_switch.active_tab.as_deref(),
                Some(canonical_c.as_str())
            );

            // Now hold `publish_gate` while session_2 closes C with a pending selection hint for A.
            let publish_guard = manager
                .publish_gate
                .lock()
                .expect("lock publish gate for close");
            let close_task = tauri::async_runtime::spawn({
                let manager = Arc::clone(&manager);
                let repos = Arc::clone(&repos);
                let tab_c = tab_c.clone();
                let tab_a = tab_a.clone();
                async move {
                    manager
                        .close(&repos, &tab_c, Some(&tab_a), Some(1), Some(session_2))
                        .await
                }
            });
            assert!(
                wait_for_staged_tab_tmp(temp.path()),
                "close must stage tabs temp file before gate"
            );

            let _session_3 = manager.advance_selection_session();
            drop(publish_guard);

            // Because session_2 was invalidated before publish, closing C falls back to memory's active
            // tab (C -> previous neighbor B), rather than publishing session_2's stale hint A.
            let after_close = close_task
                .await
                .expect("close task join")
                .expect("close completes");
            assert_eq!(after_close.active_tab_id.as_ref(), Some(&tab_b));
            let persisted_after_close: PersistedTabs =
                serde_json::from_str(&fs::read_to_string(&tabs_file).expect("read tabs.json"))
                    .expect("parse");
            assert_eq!(
                persisted_after_close.active_tab.as_deref(),
                Some(canonical_b.as_str())
            );
        });
    }

    #[test]
    fn open_before_restore_and_restore_error_preserve_in_memory_tabs_without_persistence() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let repo_a = temp.path().join("repo-a");
            let repo_b = temp.path().join("repo-b");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);

            // Opening directly when persistence config failed still opens the first repository cleanly.
            let repos_open_first = Arc::new(RepositoryRegistry::new());
            let open_first_manager = TabManager::new();
            open_first_manager.set_persistence_error(
                "Failed to resolve application data directory for tab persistence: missing home"
                    .to_owned(),
            );
            let first_open = open_first_manager
                .open(&runner, &repos_open_first, repo_a.clone())
                .await
                .expect("first open succeeds without persistence");
            assert_eq!(first_open.tabs.len(), 1);

            // Explicit restore on launch surfaces the unavailable-persistence error while still allowing in-memory opens.
            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::new();
            manager.set_persistence_error(
                "Failed to resolve application data directory for tab persistence: missing home"
                    .to_owned(),
            );

            let restore_err = manager
                .restore(&runner, &repos)
                .await
                .expect_err("restore should report unavailable persistence");
            assert!(restore_err.message.contains("tab persistence"));

            // In-memory tab operations stay usable even when persistence could not be configured.
            let opened = manager
                .open(&runner, &repos, repo_b)
                .await
                .expect("in-memory open works");
            assert_eq!(opened.tabs.len(), 1);
        });
    }

    #[test]
    fn cancelled_close_retains_serialization_and_closes_repository() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            let repo_b = temp.path().join("repo-b");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            let canonical_b = fs::canonicalize(&repo_b)
                .expect("canonical b")
                .to_string_lossy()
                .into_owned();

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = Arc::new(TabManager::with_persistence_path(tabs_file.clone()));
            let snap_a = manager.open(&runner, &repos, repo_a).await.expect("open a");
            let tab_a = snap_a.active_tab_id.expect("tab a");
            let snap_b = manager.open(&runner, &repos, repo_b).await.expect("open b");
            let tab_b = snap_b.active_tab_id.expect("tab b");
            assert_eq!(repos.list().len(), 2);

            let publish_guard = manager
                .publish_gate
                .lock()
                .expect("lock publish gate for cancelled close");
            {
                let close_a_future = manager.close(&repos, &tab_a, None, None, None);
                assert!(
                    pin_and_cancel_after_tmp(close_a_future, temp.path()),
                    "cancelled close future never reached staged temp file"
                );
            }
            drop(publish_guard);

            // Dropping the caller future must still keep locks until repository A closes cleanly.
            let after_active = manager
                .set_active(&tab_b, None, None)
                .await
                .expect("set_active waits on serialized cancelled close");
            assert_eq!(after_active.tabs.len(), 1);
            assert_eq!(after_active.active_tab_id.as_ref(), Some(&tab_b));
            assert_eq!(repos.list().len(), 1);

            let persisted: PersistedTabs =
                serde_json::from_str(&fs::read_to_string(&tabs_file).expect("read tabs.json"))
                    .expect("parse");
            assert_eq!(persisted.tabs, vec![canonical_b]);
        });
    }

    fn pin_and_cancel_after_tmp(fut: impl std::future::Future, dir: &Path) -> bool {
        let mut pinned = std::pin::pin!(fut);
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        for _ in 0..200 {
            let _ = pinned.as_mut().poll(&mut context);
            if has_staged_tab_tmp(dir) {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        false
    }

    #[test]
    fn reopening_tab_updates_session_id_after_direct_registry_close() {
        let runner = real_git_runner();
        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let tabs_file = temp.path().join("tabs.json");
            let repo_a = temp.path().join("repo-a");
            init_repo(&runner, &repo_a);

            let repos = Arc::new(RepositoryRegistry::new());
            let manager = TabManager::with_persistence_path(tabs_file);
            let first = manager
                .open(&runner, &repos, repo_a.clone())
                .await
                .expect("first open");
            let TabEntry::Open {
                repository: first_repo,
                ..
            } = &first.tabs[0]
            else {
                unreachable!("expected open tab");
            };

            repos.close(&first_repo.id).expect("close repo");

            let reopened = manager.open(&runner, &repos, repo_a).await.expect("reopen");
            assert_eq!(reopened.tabs.len(), 1);
            let TabEntry::Open {
                repository: second_repo,
                ..
            } = &reopened.tabs[0]
            else {
                unreachable!("expected open tab after reopen");
            };
            assert_ne!(second_repo.id, first_repo.id);
            assert!(repos.path_for(&second_repo.id).is_ok());
        });
    }
}
