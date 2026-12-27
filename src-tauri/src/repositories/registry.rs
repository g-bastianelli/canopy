use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::async_runtime::{Mutex as AsyncMutex, spawn, spawn_blocking};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::runner::ProcessRunner;
use crate::repositories::auto_fetch::{
    AutoFetchCoordinator, AutoFetchWorker, DEFAULT_AUTO_FETCH_INTERVAL,
};
use crate::repositories::events::{
    AutoFetchState, AutoFetchStatusEvent, OperationFinishedEvent, OperationStartedEvent,
    RepositoryEventSink, SyncTrigger, SyncTriggeredEvent,
};
use crate::repositories::watcher::{
    DEFAULT_DEBOUNCE_WINDOW, RepositoryWatcher, resolve_watch_paths,
};

/// Opaque backend identifier for an open repository working copy.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(transparent)]
#[ts(type = "string")]
pub struct RepositoryId(String);

impl RepositoryId {
    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for RepositoryId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Public summary of an open repository session. The canonical filesystem path
/// stays inside the Rust backend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RepositorySession {
    pub id: RepositoryId,
    pub name: String,
}

#[derive(Debug)]
struct RepositoryHandle {
    session: RepositorySession,
    canonical_path: PathBuf,
    operation_lock: Arc<AsyncMutex<()>>,
    fetch_lock: Arc<AsyncMutex<()>>,
    auto_fetch_coordinator: Arc<AutoFetchCoordinator>,
}

#[derive(Debug, Clone)]
struct ActiveOperation {
    operation: String,
    revision: u64,
}

#[derive(Default)]
pub(super) struct RegistryState {
    next_id: u64,
    operation_revision: u64,
    sync_revision: u64,
    auto_fetch_interval_override: Option<Duration>,
    order: Vec<RepositoryId>,
    by_id: HashMap<RepositoryId, Arc<RepositoryHandle>>,
    by_path: HashMap<PathBuf, RepositoryId>,
    locks_by_path: HashMap<PathBuf, Weak<AsyncMutex<()>>>,
    fetch_locks_by_common_dir: HashMap<PathBuf, Weak<AsyncMutex<()>>>,
    auto_fetch_coordinators_by_common_dir: HashMap<PathBuf, Weak<AutoFetchCoordinator>>,
    active_operations: HashMap<PathBuf, ActiveOperation>,
    event_sink: Option<Arc<dyn RepositoryEventSink>>,
    watchers: HashMap<RepositoryId, RepositoryWatcher>,
    auto_fetchers: HashMap<RepositoryId, AutoFetchWorker>,
    auto_fetch_statuses: HashMap<RepositoryId, AutoFetchStatusEvent>,
    latest_sync_triggers: HashMap<RepositoryId, SyncTriggeredEvent>,
}

impl RegistryState {
    pub(super) fn has_repository(&self, repository_id: &RepositoryId) -> bool {
        self.by_id.contains_key(repository_id)
    }

    pub(super) fn record_auto_fetch_status(
        &mut self,
        repository_id: &RepositoryId,
        status: AutoFetchState,
    ) -> AutoFetchStatusEvent {
        self.sync_revision += 1;
        let event = AutoFetchStatusEvent {
            repository_id: repository_id.clone(),
            status,
            revision: self.sync_revision,
        };
        self.auto_fetch_statuses
            .insert(repository_id.clone(), event.clone());
        event
    }

    pub(super) fn record_sync_trigger(
        &mut self,
        repository_id: &RepositoryId,
        trigger: SyncTrigger,
    ) -> SyncTriggeredEvent {
        self.sync_revision += 1;
        let event = SyncTriggeredEvent {
            repository_id: repository_id.clone(),
            trigger,
            revision: self.sync_revision,
        };
        self.latest_sync_triggers
            .insert(repository_id.clone(), event.clone());
        event
    }
}

impl fmt::Debug for RegistryState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RegistryState")
            .field("next_id", &self.next_id)
            .field("operation_revision", &self.operation_revision)
            .field("order", &self.order)
            .field("watcher_count", &self.watchers.len())
            .finish_non_exhaustive()
    }
}

/// Owns open repository sessions, mapping each canonical working-copy path to
/// one `RepositoryId` and serializing mutating operations per repository.
#[derive(Debug, Default)]
pub(crate) struct RepositoryRegistry {
    state: Arc<Mutex<RegistryState>>,
}

impl RepositoryRegistry {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    pub(crate) fn with_event_sink(sink: Arc<dyn RepositoryEventSink>) -> Self {
        let registry = Self::new();
        registry.set_event_sink(sink);
        registry
    }

    #[cfg(test)]
    pub(crate) fn with_event_sink_and_interval(
        sink: Arc<dyn RepositoryEventSink>,
        interval: Duration,
    ) -> Self {
        let registry = Self::with_event_sink(sink);
        lock_state(&registry.state).auto_fetch_interval_override = Some(interval);
        registry
    }

    pub(crate) fn set_event_sink(&self, sink: Arc<dyn RepositoryEventSink>) {
        let mut guard = lock_state(&self.state);
        guard.event_sink = Some(sink);
    }

    /// Starts file watching for `repository_id` when an event sink is
    /// configured and no watcher is already active for that session.
    pub(crate) async fn ensure_watching(
        &self,
        runner: &Arc<ProcessRunner>,
        repository_id: &RepositoryId,
    ) {
        let (canonical_path, event_sink) = {
            let guard = lock_state(&self.state);
            if guard.watchers.contains_key(repository_id) {
                return;
            }
            let Some(handle) = guard.by_id.get(repository_id) else {
                return;
            };
            let Some(sink) = guard.event_sink.as_ref().map(Arc::clone) else {
                return;
            };
            (handle.canonical_path.clone(), sink)
        };

        let runner = Arc::clone(runner);
        let repo_id = repository_id.clone();
        let watcher = spawn_blocking(move || {
            let paths = resolve_watch_paths(&runner, &canonical_path).ok()?;
            RepositoryWatcher::start(repo_id, paths, runner, event_sink, DEFAULT_DEBOUNCE_WINDOW)
                .ok()
        })
        .await
        .ok()
        .flatten();

        let Some(watcher) = watcher else {
            return;
        };

        let discarded = {
            let mut guard = lock_state(&self.state);
            if guard.by_id.contains_key(repository_id)
                && !guard.watchers.contains_key(repository_id)
            {
                guard.watchers.insert(repository_id.clone(), watcher);
                None
            } else {
                Some(watcher)
            }
        };
        drop(discarded);
    }

    /// Starts periodic automatic fetch for `repository_id` when an event sink
    /// is configured and no auto-fetcher is already active for that session.
    pub(crate) fn ensure_auto_fetch(
        &self,
        runner: &Arc<ProcessRunner>,
        repository_id: &RepositoryId,
    ) {
        enum EnsureEmit {
            Started {
                sink: Arc<dyn RepositoryEventSink>,
                status: AutoFetchStatusEvent,
                sync: SyncTriggeredEvent,
            },
            Failed {
                sink: Arc<dyn RepositoryEventSink>,
                status: AutoFetchStatusEvent,
                sync: SyncTriggeredEvent,
            },
        }

        let emitted = {
            let mut guard = lock_state(&self.state);
            if guard.auto_fetchers.contains_key(repository_id) {
                return;
            }
            let Some(handle) = guard.by_id.get(repository_id).cloned() else {
                return;
            };
            let Some(sink) = guard.event_sink.as_ref().map(Arc::clone) else {
                return;
            };
            let interval = guard
                .auto_fetch_interval_override
                .unwrap_or(DEFAULT_AUTO_FETCH_INTERVAL);

            match AutoFetchWorker::start(
                repository_id,
                handle.canonical_path.clone(),
                Arc::clone(runner),
                Arc::clone(&handle.auto_fetch_coordinator),
                Arc::downgrade(&self.state),
                Arc::clone(&sink),
                interval,
            ) {
                Ok(worker) => {
                    guard.auto_fetchers.insert(repository_id.clone(), worker);
                    let status =
                        guard.record_auto_fetch_status(repository_id, AutoFetchState::Idle);
                    let sync = guard.record_sync_trigger(repository_id, SyncTrigger::TabOpen);
                    Some(EnsureEmit::Started { sink, status, sync })
                }
                Err(error) => {
                    let command_error =
                        CommandError::internal(format!("Failed to start automatic fetch: {error}"));
                    let status = guard.record_auto_fetch_status(
                        repository_id,
                        AutoFetchState::Failed {
                            error: command_error,
                        },
                    );
                    let sync = guard.record_sync_trigger(repository_id, SyncTrigger::TabOpen);
                    Some(EnsureEmit::Failed { sink, status, sync })
                }
            }
        };

        match emitted {
            Some(
                EnsureEmit::Started { sink, status, sync }
                | EnsureEmit::Failed { sink, status, sync },
            ) => {
                sink.emit_auto_fetch_status(&status);
                sink.emit_sync_triggered(&sync);
            }
            None => {}
        }
    }

    /// Stops all active watchers and automatic-fetch workers without removing
    /// persisted tabs (called during registry teardown and app exit).
    pub(crate) fn shutdown(&self) {
        let (watchers, auto_fetchers) = {
            let mut guard = lock_state(&self.state);
            let watchers: Vec<_> = guard.watchers.drain().map(|(_, watcher)| watcher).collect();
            let auto_fetchers: Vec<_> = guard
                .auto_fetchers
                .drain()
                .map(|(_, worker)| worker)
                .collect();
            (watchers, auto_fetchers)
        };
        drop(auto_fetchers);
        drop(watchers);
    }

    /// Resolves `path` to its canonical git working-copy root and shared
    /// common git directory without holding the registry lock, then registers
    /// or reuses its session.
    pub(crate) async fn open(
        &self,
        runner: &Arc<ProcessRunner>,
        path: PathBuf,
    ) -> Result<RepositorySession, CommandError> {
        let runner_clone = Arc::clone(runner);
        let (canonical_path, common_git_dir) =
            spawn_blocking(move || runner_clone.resolve_working_copy_paths(&path))
                .await
                .map_err(|error| CommandError::internal(format!("Task join error: {error}")))??;

        let session = self.register_repository_paths(canonical_path, common_git_dir);
        self.ensure_watching(runner, &session.id).await;
        self.ensure_auto_fetch(runner, &session.id);
        Ok(session)
    }

    #[cfg(test)]
    pub(crate) fn register_canonical_path(&self, canonical_path: PathBuf) -> RepositorySession {
        self.register_repository_paths(canonical_path.clone(), canonical_path)
    }

    pub(crate) fn register_repository_paths(
        &self,
        canonical_path: PathBuf,
        common_git_dir: PathBuf,
    ) -> RepositorySession {
        let mut guard = lock_state(&self.state);
        if let Some(existing_id) = guard.by_path.get(&canonical_path).cloned()
            && let Some(handle) = guard.by_id.get(&existing_id)
        {
            return handle.session.clone();
        }

        guard.next_id += 1;
        let id = RepositoryId(format!("repo-{}", guard.next_id));
        let name = display_name_for_path(&canonical_path);
        let session = RepositorySession {
            id: id.clone(),
            name,
        };
        guard
            .locks_by_path
            .retain(|_, weak| weak.strong_count() > 0);
        guard
            .fetch_locks_by_common_dir
            .retain(|_, weak| weak.strong_count() > 0);
        guard
            .auto_fetch_coordinators_by_common_dir
            .retain(|_, weak| weak.strong_count() > 0);
        // Reuse any active lock still held for this canonical path so closing and
        // reopening a session while a mutation is in flight never breaks serialization.
        let operation_lock = guard
            .locks_by_path
            .get(&canonical_path)
            .and_then(Weak::upgrade)
            .unwrap_or_else(|| Arc::new(AsyncMutex::new(())));
        guard
            .locks_by_path
            .insert(canonical_path.clone(), Arc::downgrade(&operation_lock));

        // Linked worktrees share remote-tracking refs in `common_git_dir`, so
        // serialize fetch coordination and manual/auto fetches by common dir.
        let fetch_lock = guard
            .fetch_locks_by_common_dir
            .get(&common_git_dir)
            .and_then(Weak::upgrade)
            .unwrap_or_else(|| Arc::new(AsyncMutex::new(())));
        guard
            .fetch_locks_by_common_dir
            .insert(common_git_dir.clone(), Arc::downgrade(&fetch_lock));

        let auto_fetch_coordinator = guard
            .auto_fetch_coordinators_by_common_dir
            .get(&common_git_dir)
            .and_then(Weak::upgrade)
            .unwrap_or_else(|| Arc::new(AutoFetchCoordinator::new()));
        guard
            .auto_fetch_coordinators_by_common_dir
            .insert(common_git_dir, Arc::downgrade(&auto_fetch_coordinator));

        let handle = Arc::new(RepositoryHandle {
            session: session.clone(),
            canonical_path: canonical_path.clone(),
            operation_lock,
            fetch_lock,
            auto_fetch_coordinator,
        });

        guard.order.push(id.clone());
        guard.by_path.insert(canonical_path, id.clone());
        guard.by_id.insert(id, handle);

        session
    }

    pub(crate) fn close(&self, repository_id: &RepositoryId) -> Result<(), CommandError> {
        self.close_session(repository_id, None)
    }

    pub(super) fn close_session(
        &self,
        repository_id: &RepositoryId,
        replacement: Option<&RepositoryId>,
    ) -> Result<(), CommandError> {
        let (handle, watcher, auto_fetcher) = {
            let mut guard = lock_state(&self.state);
            let Some(handle) = guard.by_id.remove(repository_id) else {
                return Err(CommandError::repository_not_found(repository_id.as_str()));
            };
            guard.by_path.remove(&handle.canonical_path);
            guard.order.retain(|id| id != repository_id);
            let watcher = guard.watchers.remove(repository_id);
            let auto_fetcher = guard.auto_fetchers.remove(repository_id);
            guard.auto_fetch_statuses.remove(repository_id);
            guard.latest_sync_triggers.remove(repository_id);
            guard
                .locks_by_path
                .retain(|_, weak| weak.strong_count() > 0);
            guard
                .fetch_locks_by_common_dir
                .retain(|_, weak| weak.strong_count() > 0);
            guard
                .auto_fetch_coordinators_by_common_dir
                .retain(|_, weak| weak.strong_count() > 0);
            (handle, watcher, auto_fetcher)
        };
        drop(auto_fetcher);
        handle
            .auto_fetch_coordinator
            .finish_timer(repository_id, replacement);
        drop(watcher);
        Ok(())
    }

    pub(crate) fn list(&self) -> Vec<RepositorySession> {
        let guard = lock_state(&self.state);
        guard
            .order
            .iter()
            .filter_map(|id| guard.by_id.get(id).map(|handle| handle.session.clone()))
            .collect()
    }

    pub(crate) fn running_operations(&self) -> Vec<OperationStartedEvent> {
        let guard = lock_state(&self.state);
        guard
            .order
            .iter()
            .filter_map(|id| {
                let handle = guard.by_id.get(id)?;
                let active = guard.active_operations.get(&handle.canonical_path)?;
                Some(OperationStartedEvent {
                    repository_id: handle.session.id.clone(),
                    operation: active.operation.clone(),
                    revision: active.revision,
                })
            })
            .collect()
    }

    pub(crate) fn auto_fetch_statuses(&self) -> Vec<AutoFetchStatusEvent> {
        let guard = lock_state(&self.state);
        guard
            .order
            .iter()
            .filter_map(|id| guard.auto_fetch_statuses.get(id).cloned())
            .collect()
    }

    pub(crate) fn latest_sync_triggers(&self) -> Vec<SyncTriggeredEvent> {
        let guard = lock_state(&self.state);
        guard
            .order
            .iter()
            .filter_map(|id| guard.latest_sync_triggers.get(id).cloned())
            .collect()
    }

    /// Whether a Canopy tab has the working copy at `path` open.
    /// Whether a tab is open on `path` or on a folder inside it.
    pub(crate) fn is_open_within(&self, path: &Path) -> bool {
        let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        lock_state(&self.state)
            .by_path
            .keys()
            .any(|open| open.starts_with(&canonical))
    }

    #[cfg(test)]
    pub(crate) fn path_for(&self, repository_id: &RepositoryId) -> Result<PathBuf, CommandError> {
        let handle = self.handle_for(repository_id)?;
        Ok(handle.canonical_path.clone())
    }

    pub(super) fn reserve_for_replacement(
        &self,
        id: &RepositoryId,
    ) -> Result<impl Drop, CommandError> {
        let handle = self.handle_for(id)?;
        Arc::clone(&handle.operation_lock)
            .try_lock_owned()
            .map_err(|_| {
                let running = lock_state(&self.state)
                    .active_operations
                    .get(&handle.canonical_path)
                    .map(|active| active.operation.clone());
                let name = running
                    .or_else(|| handle.auto_fetch_coordinator.pending_operation(id))
                    .unwrap_or_else(|| "a Git operation".to_owned());
                CommandError::internal(format!("Unavailable while {name} is running."))
            })
    }

    #[cfg(test)]
    pub(crate) fn is_operation_locked(&self, repository_id: &RepositoryId) -> bool {
        self.handle_for(repository_id)
            .is_ok_and(|handle| handle.operation_lock.try_lock().is_err())
    }

    /// Single entry point for mutating operations on a repository. Acquires the
    /// per-repository operation lock, stops any running automatic fetch,
    /// emits `operation-started`, runs `task` on a blocking thread, and emits
    /// `operation-finished` before releasing the lock.
    pub(crate) async fn run_mutating_operation<T, F>(
        &self,
        repository_id: &RepositoryId,
        operation: impl Into<String>,
        events: &Arc<dyn RepositoryEventSink>,
        task: F,
    ) -> Result<T, CommandError>
    where
        T: Send + 'static,
        F: FnOnce(PathBuf) -> Result<T, CommandError> + Send + 'static,
    {
        self.run_mutating_operation_inner(repository_id, operation, events, false, false, task)
            .await
    }

    /// Runs a mutating operation that also fetches from a remote through the shared
    /// per-repository fetch lock (preventing concurrent fetch collisions across
    /// linked worktrees) without emitting `SyncTrigger::ManualFetch`.
    pub(crate) async fn run_mutating_fetch_operation<T, F>(
        &self,
        repository_id: &RepositoryId,
        operation: impl Into<String>,
        events: &Arc<dyn RepositoryEventSink>,
        task: F,
    ) -> Result<T, CommandError>
    where
        T: Send + 'static,
        F: FnOnce(PathBuf) -> Result<T, CommandError> + Send + 'static,
    {
        self.run_mutating_operation_inner(repository_id, operation, events, true, false, task)
            .await
    }

    /// Runs a manual user fetch through the same per-repository mutation entry
    /// point, also resetting the automatic-fetch interval timer and emitting
    /// `SyncTrigger::ManualFetch` upon completion.
    pub(crate) async fn run_manual_fetch<T, F>(
        &self,
        repository_id: &RepositoryId,
        operation: impl Into<String>,
        events: &Arc<dyn RepositoryEventSink>,
        task: F,
    ) -> Result<T, CommandError>
    where
        T: Send + 'static,
        F: FnOnce(PathBuf) -> Result<T, CommandError> + Send + 'static,
    {
        self.run_mutating_operation_inner(repository_id, operation, events, true, true, task)
            .await
    }

    async fn run_mutating_operation_inner<T, F>(
        &self,
        repository_id: &RepositoryId,
        operation: impl Into<String>,
        events: &Arc<dyn RepositoryEventSink>,
        acquire_fetch_lock: bool,
        is_manual_fetch: bool,
        task: F,
    ) -> Result<T, CommandError>
    where
        T: Send + 'static,
        F: FnOnce(PathBuf) -> Result<T, CommandError> + Send + 'static,
    {
        let handle = self.handle_for(repository_id)?;
        let operation_name = operation.into();
        let coordinator = Arc::clone(&handle.auto_fetch_coordinator);
        let mut mutation_guard = coordinator.begin_user_mutation(repository_id, &operation_name);
        let owned_guard = Arc::clone(&handle.operation_lock).lock_owned().await;
        // A worktree replacement may have closed this session while we queued.
        self.handle_for(repository_id)?;
        spawn_blocking(move || coordinator.stop_auto_fetch())
            .await
            .map_err(|error| CommandError::internal(format!("Task join error: {error}")))?;
        let fetch_guard = if acquire_fetch_lock {
            Some(Arc::clone(&handle.fetch_lock).lock_owned().await)
        } else {
            None
        };
        let events = Arc::clone(events);
        let repo_id = handle.session.id.clone();
        let repo_path = handle.canonical_path.clone();
        let registry_state = Arc::clone(&self.state);

        // Execute inside an owned spawned task so dropping the caller future
        // cannot release the lock early or skip `operation-finished`.
        spawn(async move {
            let operation_guard = owned_guard;
            let shared_fetch_guard = fetch_guard;
            let start_revision = begin_operation(&registry_state, &repo_path, &operation_name);
            events.emit_operation_started(&OperationStartedEvent {
                repository_id: repo_id.clone(),
                operation: operation_name.clone(),
                revision: start_revision,
            });

            let task_path = repo_path.clone();
            let result = match spawn_blocking(move || task(task_path)).await {
                Ok(outcome) => outcome,
                Err(error) => Err(CommandError::internal(format!("Task join error: {error}"))),
            };

            if is_manual_fetch {
                mutation_guard.mark_manual_fetch();
            }

            finish_operation(
                &registry_state,
                &repo_path,
                &repo_id,
                &operation_name,
                is_manual_fetch,
                result.is_ok(),
                &*events,
            );

            drop(shared_fetch_guard);
            drop(mutation_guard);
            drop(operation_guard);
            result
        })
        .await
        .map_err(|error| CommandError::internal(format!("Task join error: {error}")))?
    }

    /// Runs a concurrent read-only operation against a repository without
    /// acquiring the per-repository mutation lock.
    pub(crate) async fn run_read_operation<T, F>(
        &self,
        repository_id: &RepositoryId,
        task: F,
    ) -> Result<T, CommandError>
    where
        T: Send + 'static,
        F: FnOnce(PathBuf) -> Result<T, CommandError> + Send + 'static,
    {
        let handle = self.handle_for(repository_id)?;
        let repo_path = handle.canonical_path.clone();
        spawn_blocking(move || task(repo_path))
            .await
            .map_err(|error| CommandError::internal(format!("Task join error: {error}")))?
    }

    fn handle_for(
        &self,
        repository_id: &RepositoryId,
    ) -> Result<Arc<RepositoryHandle>, CommandError> {
        let guard = lock_state(&self.state);
        guard
            .by_id
            .get(repository_id)
            .cloned()
            .ok_or_else(|| CommandError::repository_not_found(repository_id.as_str()))
    }
}

impl Drop for RepositoryRegistry {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn begin_operation(
    registry_state: &Arc<Mutex<RegistryState>>,
    repo_path: &Path,
    operation_name: &str,
) -> u64 {
    let mut guard = lock_state(registry_state);
    guard.operation_revision += 1;
    let revision = guard.operation_revision;
    guard.active_operations.insert(
        repo_path.to_path_buf(),
        ActiveOperation {
            operation: operation_name.to_owned(),
            revision,
        },
    );
    revision
}

fn finish_operation(
    registry_state: &Arc<Mutex<RegistryState>>,
    repo_path: &Path,
    repo_id: &RepositoryId,
    operation_name: &str,
    is_manual_fetch: bool,
    succeeded: bool,
    events: &dyn RepositoryEventSink,
) {
    let (finish_revision, reopened_id, manual_fetch_events) = {
        let mut guard = lock_state(registry_state);
        guard.operation_revision += 1;
        let revision = guard.operation_revision;
        guard.active_operations.remove(repo_path);
        let reopened = guard
            .by_path
            .get(repo_path)
            .filter(|id| *id != repo_id)
            .cloned();

        let mut sync_events = Vec::new();
        if is_manual_fetch {
            let mut target_ids = Vec::new();
            if guard.has_repository(repo_id) {
                target_ids.push(repo_id.clone());
            }
            if let Some(current_id) = reopened.as_ref()
                && guard.has_repository(current_id)
            {
                target_ids.push(current_id.clone());
            }
            for target_id in target_ids {
                let status = if succeeded {
                    Some(guard.record_auto_fetch_status(&target_id, AutoFetchState::Idle))
                } else {
                    None
                };
                let sync = guard.record_sync_trigger(&target_id, SyncTrigger::ManualFetch);
                sync_events.push((status, sync));
            }
        }
        (revision, reopened, sync_events)
    };

    for (maybe_status, sync_event) in manual_fetch_events {
        if let Some(status_event) = maybe_status {
            events.emit_auto_fetch_status(&status_event);
        }
        events.emit_sync_triggered(&sync_event);
    }

    events.emit_operation_finished(&OperationFinishedEvent {
        repository_id: repo_id.clone(),
        operation: operation_name.to_owned(),
        succeeded,
        revision: finish_revision,
    });
    if let Some(current_id) = reopened_id {
        events.emit_operation_finished(&OperationFinishedEvent {
            repository_id: current_id,
            operation: operation_name.to_owned(),
            succeeded,
            revision: finish_revision,
        });
    }
}

fn lock_state(mutex: &Mutex<RegistryState>) -> MutexGuard<'_, RegistryState> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(super) fn display_name_for_path(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::error::FailureClass;
    use crate::git::runner::GitRunMode;
    use crate::repositories::events::RepositoryChangedEvent;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::sync::Condvar;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};
    use tempfile::TempDir;

    struct BoundedRendezvous {
        arrived: Mutex<usize>,
        ready: Condvar,
    }

    impl BoundedRendezvous {
        fn new() -> Self {
            Self {
                arrived: Mutex::new(0),
                ready: Condvar::new(),
            }
        }

        fn arrive_and_wait(&self, timeout: Duration) -> bool {
            let mut count = self.arrived.lock().unwrap_or_else(PoisonError::into_inner);
            *count += 1;
            if *count >= 2 {
                self.ready.notify_all();
                return true;
            }
            let deadline = Instant::now() + timeout;
            while *count < 2 {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return false;
                }
                let (next_count, _) = self
                    .ready
                    .wait_timeout(count, remaining)
                    .unwrap_or_else(PoisonError::into_inner);
                count = next_count;
            }
            true
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum RecordedEvent {
        Changed(RepositoryId),
        Started(RepositoryId, String),
        Finished(RepositoryId, String, bool),
    }

    #[derive(Default)]
    struct TestEventSink {
        events: Mutex<Vec<RecordedEvent>>,
    }

    impl TestEventSink {
        fn snapshot(&self) -> Vec<RecordedEvent> {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone()
        }
    }

    impl RepositoryEventSink for TestEventSink {
        fn emit_repository_changed(&self, payload: &RepositoryChangedEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedEvent::Changed(payload.repository_id.clone()));
        }

        fn emit_operation_started(&self, payload: &OperationStartedEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedEvent::Started(
                    payload.repository_id.clone(),
                    payload.operation.clone(),
                ));
        }

        fn emit_operation_finished(&self, payload: &OperationFinishedEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedEvent::Finished(
                    payload.repository_id.clone(),
                    payload.operation.clone(),
                    payload.succeeded,
                ));
        }
    }

    fn real_git_runner() -> Arc<ProcessRunner> {
        let env = ShellEnv::detect();
        assert!(env.executable(ExecutableKind::Git).is_some());
        Arc::new(ProcessRunner::new(Arc::new(env)))
    }

    fn init_repo(runner: &ProcessRunner, dir: &Path) {
        runner
            .run_git(dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        fs::write(dir.join("file.txt"), "hello\n").expect("write file");
        runner
            .run_git(dir, GitRunMode::Mutation, ["add", "file.txt"])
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
    fn closing_a_worktree_removes_its_timer_even_if_a_manual_fetch_finishes_late() {
        let registry = RepositoryRegistry::with_event_sink(Arc::new(TestEventSink::default()));
        let temp = TempDir::new().expect("temp dir");
        let common = temp.path().to_owned();
        let session = registry.register_repository_paths(common.join("a"), common.clone());
        let other = registry.register_repository_paths(common.join("b"), common);
        let handle = registry.handle_for(&other.id).expect("other session");
        let coordinator = &handle.auto_fetch_coordinator;
        registry.ensure_auto_fetch(&real_git_runner(), &session.id);
        let deadline = Instant::now() + Duration::from_secs(5);
        while coordinator.timer_started_at(&session.id).is_none() {
            assert!(Instant::now() < deadline, "timer did not start");
            std::thread::sleep(Duration::from_millis(5));
        }
        let mut fetch = coordinator.begin_user_mutation(&session.id, "fetch");
        registry.close(&session.id).expect("close session");
        assert_eq!(coordinator.timer_started_at(&session.id), None);
        fetch.mark_manual_fetch();
        drop(fetch);
        assert_eq!(coordinator.timer_started_at(&session.id), None);
    }

    #[test]
    fn worktree_switch_refuses_a_mutation_waiting_for_the_shared_fetch_lock() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let registry = Arc::new(RepositoryRegistry::new());
            let tabs = crate::repositories::tabs::TabManager::new();
            let temp = TempDir::new().expect("temp dir");
            init_repo(&runner, temp.path());
            let target = temp.path().join("linked");
            runner
                .run_git(
                    temp.path(),
                    GitRunMode::Mutation,
                    ["worktree", "add", "--detach", "linked"],
                )
                .expect("add worktree");
            tabs.open(&runner, &registry, temp.path().to_owned())
                .await
                .expect("open source");
            let id = &registry.list()[0].id;
            let handle = registry.handle_for(id).expect("session");
            let fetch = handle.fetch_lock.lock().await;
            let sink: Arc<dyn RepositoryEventSink> = Arc::new(TestEventSink::default());
            let pull = tauri::async_runtime::spawn({
                let registry = Arc::clone(&registry);
                let id = id.clone();
                async move {
                    registry
                        .run_mutating_fetch_operation(&id, "pull", &sink, |_| Ok(()))
                        .await
                }
            });
            let deadline = Instant::now() + Duration::from_secs(5);
            while !registry.is_operation_locked(id) {
                assert!(Instant::now() < deadline, "pull did not start");
                std::thread::sleep(Duration::from_millis(5));
            }
            assert_eq!(registry.running_operations(), []);
            let common_dir = runner.resolve_working_copy_paths(&target).expect("paths").1;
            let switched = tabs
                .open_worktree(
                    &runner,
                    &registry,
                    id,
                    target,
                    common_dir,
                    tabs.current_selection_session(),
                )
                .await;
            drop(fetch);
            pull.await.expect("join pull").expect("pull succeeds");
            let error = switched.expect_err("queued pull keeps its tab");
            assert!(error.message.contains("pull"), "{}", error.message);
            assert!(registry.path_for(id).is_ok());
        });
    }

    #[test]
    fn worktree_switch_rejects_a_mutation_queued_for_a_closed_session() {
        tauri::async_runtime::block_on(async {
            let registry = RepositoryRegistry::new();
            let temp = TempDir::new().expect("temp dir");
            let session = registry.register_canonical_path(temp.path().to_owned());
            let reservation = registry
                .reserve_for_replacement(&session.id)
                .expect("reserve source");
            let sink: Arc<dyn RepositoryEventSink> = Arc::new(TestEventSink::default());
            let mut push = std::pin::pin!(registry.run_mutating_operation(
                &session.id,
                "push",
                &sink,
                |_| Ok(())
            ));
            let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
            assert!(push.as_mut().poll(&mut cx).is_pending());
            let handle = registry.handle_for(&session.id).expect("session");
            assert_eq!(
                handle
                    .auto_fetch_coordinator
                    .pending_operation(&session.id)
                    .as_deref(),
                Some("push")
            );
            registry.close(&session.id).expect("close session");
            drop(reservation);
            let error = push.await.expect_err("queued push must not run");
            assert!(error.message.contains("is not open"));
            assert_eq!(
                handle.auto_fetch_coordinator.pending_operation(&session.id),
                None
            );
        });
    }

    #[test]
    fn assigns_one_id_per_canonical_working_copy_and_closes_cleanly() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let registry = RepositoryRegistry::new();
            let temp = TempDir::new().expect("temp dir");

            let repo_a = temp.path().join("repo-a");
            let nested_a = repo_a.join("sub").join("dir");
            let repo_b = temp.path().join("repo-b");
            let symlink_a = temp.path().join("repo-a-link");
            fs::create_dir_all(&nested_a).expect("create nested");
            fs::create_dir_all(&repo_b).expect("create repo-b");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            symlink(&repo_a, &symlink_a).expect("create symlink");

            let session_a = registry
                .open(&runner, repo_a.clone())
                .await
                .expect("open repo-a");
            let session_nested = registry.open(&runner, nested_a).await.expect("open nested");
            let session_link = registry
                .open(&runner, symlink_a)
                .await
                .expect("open symlink");
            let session_b = registry.open(&runner, repo_b).await.expect("open repo-b");

            assert_eq!(session_a.id, session_nested.id);
            assert_eq!(session_a.id, session_link.id);
            assert_eq!(session_a.name, "repo-a");
            assert_ne!(session_a.id, session_b.id);
            assert_eq!(registry.list(), vec![session_a.clone(), session_b.clone()]);
            assert_eq!(
                registry.path_for(&session_a.id).expect("path_for"),
                fs::canonicalize(&repo_a).expect("canonicalize")
            );

            registry.close(&session_a.id).expect("close repo-a");
            assert_eq!(registry.list(), vec![session_b]);
            assert!(registry.close(&session_a.id).is_err());
        });
    }

    #[test]
    fn serializes_mutations_per_repository_and_orders_events() {
        tauri::async_runtime::block_on(async {
            let registry = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("create repo dir");

            let session = registry.register_canonical_path(repo_dir);
            let test_sink = Arc::new(TestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();

            let active_mutations = Arc::new(AtomicUsize::new(0));
            let max_concurrent = Arc::new(AtomicUsize::new(0));

            let reg_first = Arc::clone(&registry);
            let sink_first = Arc::clone(&sink);
            let id_first = session.id.clone();
            let active_first = Arc::clone(&active_mutations);
            let max_first = Arc::clone(&max_concurrent);
            let mut_first = tauri::async_runtime::spawn(async move {
                reg_first
                    .run_mutating_operation(&id_first, "op-1", &sink_first, move |_| {
                        let current = active_first.fetch_add(1, Ordering::SeqCst) + 1;
                        max_first.fetch_max(current, Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(60));
                        active_first.fetch_sub(1, Ordering::SeqCst);
                        Ok("first")
                    })
                    .await
            });

            let reg_second = Arc::clone(&registry);
            let sink_second = Arc::clone(&sink);
            let id_second = session.id.clone();
            let active_second = Arc::clone(&active_mutations);
            let max_second = Arc::clone(&max_concurrent);
            let mut_second = tauri::async_runtime::spawn(async move {
                reg_second
                    .run_mutating_operation(&id_second, "op-2", &sink_second, move |_| {
                        let current = active_second.fetch_add(1, Ordering::SeqCst) + 1;
                        max_second.fetch_max(current, Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(20));
                        active_second.fetch_sub(1, Ordering::SeqCst);
                        Err::<(), _>(CommandError::internal("simulated mutation failure"))
                    })
                    .await
            });

            let first_outcome = mut_first.await.expect("join mut 1");
            let second_outcome = mut_second.await.expect("join mut 2");
            assert_eq!(first_outcome.expect("op-1 succeeds"), "first");
            assert!(second_outcome.is_err());
            assert_eq!(max_concurrent.load(Ordering::SeqCst), 1);

            let recorded = test_sink.snapshot();
            assert_eq!(recorded.len(), 4);
            let is_ordered = matches!(
                recorded.as_slice(),
                [
                    RecordedEvent::Started(r1, n1),
                    RecordedEvent::Finished(r2, n2, ok1),
                    RecordedEvent::Started(r3, n3),
                    RecordedEvent::Finished(r4, n4, ok2),
                ] if r1 == &session.id
                    && r2 == &session.id
                    && r3 == &session.id
                    && r4 == &session.id
                    && n1 == n2
                    && n3 == n4
                    && n1 != n3
                    && *ok1 == (n1 == "op-1")
                    && *ok2 == (n3 == "op-1")
            );
            assert!(is_ordered, "unexpected event sequence: {recorded:?}");
        });
    }

    #[test]
    fn allows_concurrent_reads_and_parallel_mutations_across_repositories() {
        tauri::async_runtime::block_on(async {
            let registry = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            let other_dir = temp.path().join("other");
            fs::create_dir_all(&repo_dir).expect("create repo dir");
            fs::create_dir_all(&other_dir).expect("create other dir");

            let session = registry.register_canonical_path(repo_dir);
            let other_session = registry.register_canonical_path(other_dir);
            let test_sink = Arc::new(TestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();

            let overlap_timeout = Duration::from_secs(5);

            // Two concurrent reads on the same repository overlap via a bounded rendezvous.
            let read_rendezvous = Arc::new(BoundedRendezvous::new());
            let rendezvous_read_a = Arc::clone(&read_rendezvous);
            let rendezvous_read_b = Arc::clone(&read_rendezvous);
            let reg_read_a = Arc::clone(&registry);
            let reg_read_b = Arc::clone(&registry);
            let repo_read_a = session.id.clone();
            let repo_read_b = session.id.clone();

            let read_a = tauri::async_runtime::spawn(async move {
                reg_read_a
                    .run_read_operation(&repo_read_a, move |_| {
                        assert!(
                            rendezvous_read_a.arrive_and_wait(overlap_timeout),
                            "same-repository reads failed to overlap within timeout"
                        );
                        Ok(1_u32)
                    })
                    .await
            });
            let read_b = tauri::async_runtime::spawn(async move {
                reg_read_b
                    .run_read_operation(&repo_read_b, move |_| {
                        assert!(
                            rendezvous_read_b.arrive_and_wait(overlap_timeout),
                            "same-repository reads failed to overlap within timeout"
                        );
                        Ok(2_u32)
                    })
                    .await
            });

            assert_eq!(read_a.await.expect("join read 1").expect("read 1"), 1);
            assert_eq!(read_b.await.expect("join read 2").expect("read 2"), 2);

            // Mutations on distinct repositories overlap concurrently.
            let repo_rendezvous = Arc::new(BoundedRendezvous::new());
            let rendezvous_a = Arc::clone(&repo_rendezvous);
            let rendezvous_b = Arc::clone(&repo_rendezvous);
            let reg_a = Arc::clone(&registry);
            let reg_b = Arc::clone(&registry);
            let sink_a = Arc::clone(&sink);
            let sink_b = Arc::clone(&sink);
            let id_a = session.id.clone();
            let id_b = other_session.id.clone();

            let task_a = tauri::async_runtime::spawn(async move {
                reg_a
                    .run_mutating_operation(&id_a, "op-a", &sink_a, move |_| {
                        assert!(
                            rendezvous_a.arrive_and_wait(overlap_timeout),
                            "cross-repository mutations failed to overlap within timeout"
                        );
                        Ok(())
                    })
                    .await
            });
            let task_b = tauri::async_runtime::spawn(async move {
                reg_b
                    .run_mutating_operation(&id_b, "op-b", &sink_b, move |_| {
                        assert!(
                            rendezvous_b.arrive_and_wait(overlap_timeout),
                            "cross-repository mutations failed to overlap within timeout"
                        );
                        Ok(())
                    })
                    .await
            });

            task_a.await.expect("join task_a").expect("op-a ok");
            task_b.await.expect("join task_b").expect("op-b ok");

            test_sink.emit_repository_changed(&RepositoryChangedEvent {
                repository_id: session.id.clone(),
            });
            assert!(matches!(
                test_sink.snapshot().last(),
                Some(RecordedEvent::Changed(id)) if id == &session.id
            ));
        });
    }

    #[test]
    fn keeps_mutations_serialized_across_close_reopen_and_dropped_caller() {
        struct ReleaseOnDrop(Arc<std::sync::atomic::AtomicBool>);
        impl Drop for ReleaseOnDrop {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        tauri::async_runtime::block_on(async {
            let registry = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("create repo dir");

            let session_one = registry.register_canonical_path(repo_dir.clone());
            let test_sink = Arc::new(TestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();

            let active = Arc::new(AtomicUsize::new(0));
            let max_concurrent = Arc::new(AtomicUsize::new(0));
            let started_signal = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let release_guard = ReleaseOnDrop(Arc::new(std::sync::atomic::AtomicBool::new(false)));

            let reg_one = Arc::clone(&registry);
            let sink_one = Arc::clone(&sink);
            let id_one = session_one.id.clone();
            let active_one = Arc::clone(&active);
            let max_one = Arc::clone(&max_concurrent);
            let started_one = Arc::clone(&started_signal);
            let release_one = Arc::clone(&release_guard.0);

            // Hold op-dropped on `release_first` through abort, close, reopen, and
            // queueing op-reopened so lock contention across reopen is deterministic.
            let dropped_task = tauri::async_runtime::spawn(async move {
                reg_one
                    .run_mutating_operation(&id_one, "op-dropped", &sink_one, move |_| {
                        started_one.store(true, Ordering::SeqCst);
                        let current = active_one.fetch_add(1, Ordering::SeqCst) + 1;
                        max_one.fetch_max(current, Ordering::SeqCst);
                        while !release_one.load(Ordering::SeqCst) {
                            std::thread::sleep(std::time::Duration::from_millis(5));
                        }
                        active_one.fetch_sub(1, Ordering::SeqCst);
                        Ok(())
                    })
                    .await
            });
            while !started_signal.load(Ordering::SeqCst) {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            dropped_task.abort();
            let _ = dropped_task.await;

            // Close and reopen the same canonical path while op-dropped is still blocked.
            registry.close(&session_one.id).expect("close session_one");
            let session_two = registry.register_canonical_path(repo_dir);
            assert_ne!(session_one.id, session_two.id);
            assert!(
                registry.is_operation_locked(&session_two.id),
                "reopened session must share the active operation lock"
            );
            assert_eq!(
                registry.running_operations(),
                vec![OperationStartedEvent {
                    repository_id: session_two.id.clone(),
                    operation: "op-dropped".to_owned(),
                    revision: 1,
                }]
            );

            let reg_two = Arc::clone(&registry);
            let sink_two = Arc::clone(&sink);
            let id_two = session_two.id.clone();
            let active_two = Arc::clone(&active);
            let max_two = Arc::clone(&max_concurrent);
            let reopened_task = tauri::async_runtime::spawn(async move {
                reg_two
                    .run_mutating_operation(&id_two, "op-reopened", &sink_two, move |_| {
                        let current = active_two.fetch_add(1, Ordering::SeqCst) + 1;
                        max_two.fetch_max(current, Ordering::SeqCst);
                        active_two.fetch_sub(1, Ordering::SeqCst);
                        Ok(())
                    })
                    .await
            });

            assert_eq!(test_sink.snapshot().len(), 1);
            drop(release_guard);

            reopened_task
                .await
                .expect("join reopened task")
                .expect("reopened mutation succeeds");

            assert_eq!(max_concurrent.load(Ordering::SeqCst), 1);
            let recorded = test_sink.snapshot();
            assert_eq!(
                recorded,
                vec![
                    RecordedEvent::Started(session_one.id.clone(), "op-dropped".to_owned()),
                    RecordedEvent::Finished(session_one.id, "op-dropped".to_owned(), true),
                    RecordedEvent::Finished(session_two.id.clone(), "op-dropped".to_owned(), true),
                    RecordedEvent::Started(session_two.id.clone(), "op-reopened".to_owned()),
                    RecordedEvent::Finished(session_two.id, "op-reopened".to_owned(), true),
                ]
            );
        });
    }

    #[test]
    fn mutating_entry_point_surfaces_index_lock_and_emits_events() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let registry = RepositoryRegistry::new();
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("create repo dir");
            init_repo(&runner, &repo_dir);

            let session = registry
                .open(&runner, repo_dir.clone())
                .await
                .expect("open repo");
            let lock_path = fs::canonicalize(&repo_dir)
                .expect("canonical repo")
                .join(".git")
                .join("index.lock");
            fs::write(&lock_path, "locked\n").expect("create lock file");
            fs::write(repo_dir.join("new.txt"), "hello\n").expect("write file");

            let test_sink = Arc::new(TestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let runner_clone = Arc::clone(&runner);
            let err = registry
                .run_mutating_operation(&session.id, "stage", &sink, move |cwd| {
                    runner_clone
                        .run_git(&cwd, GitRunMode::Mutation, ["add", "new.txt"])
                        .map(|_| ())
                })
                .await
                .expect_err("mutation must report index lock");

            assert_eq!(
                err.failure_class,
                FailureClass::IndexLocked {
                    lock_path: lock_path.to_string_lossy().into_owned(),
                }
            );
            assert!(lock_path.exists());
            assert_eq!(
                test_sink.snapshot(),
                vec![
                    RecordedEvent::Started(session.id.clone(), "stage".to_owned()),
                    RecordedEvent::Finished(session.id, "stage".to_owned(), false),
                ]
            );
        });
    }
}
