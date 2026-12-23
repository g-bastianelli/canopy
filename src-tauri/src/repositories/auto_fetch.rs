use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::git::fetch;
use crate::git::runner::{CancellableGitOutcome, ProcessCancelToken, ProcessRunner};
use crate::repositories::events::{
    AutoFetchState, RepositoryChangedEvent, RepositoryEventSink, SyncTrigger,
};
use crate::repositories::registry::{RegistryState, RepositoryId};

/// Default automatic fetch interval per open tab (D3, AC-039: 5 minutes).
pub(crate) const DEFAULT_AUTO_FETCH_INTERVAL: Duration = Duration::from_mins(5);

#[derive(Debug, Default)]
struct CoordinatorInner {
    active_mutations: Vec<(RepositoryId, Arc<str>)>,
    fetch_in_flight: bool,
    running_fetch: Option<Arc<ProcessCancelToken>>,
    /// Start of each session's current interval: tab open or last fetch.
    timer_started_at: HashMap<RepositoryId, Instant>,
}

/// Coordinates per-repository user mutating operations with background
/// automatic fetch so user actions never wait on automatic fetch (D20, AC-071,
/// AC-080) and automatic fetch waits while a user mutation is running.
#[derive(Debug, Default)]
pub(crate) struct AutoFetchCoordinator {
    inner: Mutex<CoordinatorInner>,
    cv: Condvar,
}

impl AutoFetchCoordinator {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Count queued operations too, so no automatic fetch starts between mutations.
    pub(super) fn begin_user_mutation(
        self: &Arc<Self>,
        repository_id: &RepositoryId,
        name: &str,
    ) -> UserMutationGuard {
        let operation = Arc::<str>::from(name);
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        guard
            .active_mutations
            .push((repository_id.clone(), Arc::clone(&operation)));
        UserMutationGuard {
            coordinator: Arc::clone(self),
            repository_id: repository_id.clone(),
            operation,
            record_manual_fetch: false,
        }
    }

    pub(super) fn pending_operation(&self, repository_id: &RepositoryId) -> Option<String> {
        let guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        guard
            .active_mutations
            .iter()
            .find(|(id, _)| id == repository_id)
            .map(|(_, name)| name.to_string())
    }

    /// Cancel any automatic fetch and let Git clean up its locks before the mutation.
    pub(super) fn stop_auto_fetch(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        while guard.fetch_in_flight {
            let token = guard.running_fetch.clone();
            if let Some(cancel_token) = token {
                drop(guard);
                cancel_token.cancel();
                guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
            }
            if guard.fetch_in_flight {
                guard = self.cv.wait(guard).unwrap_or_else(PoisonError::into_inner);
            }
        }
    }

    fn restart_timer(&self, repository_id: &RepositoryId) {
        self.inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .timer_started_at
            .insert(repository_id.clone(), Instant::now());
    }

    /// After the worker stops, only an in-place replacement without a schedule of
    /// its own inherits its interval (AC-039).
    pub(super) fn finish_timer(&self, from: &RepositoryId, replacement: Option<&RepositoryId>) {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(started_at) = guard.timer_started_at.remove(from)
            && let Some(to) = replacement
        {
            guard
                .timer_started_at
                .entry(to.clone())
                .or_insert(started_at);
        }
    }

    #[cfg(test)]
    pub(super) fn timer_started_at(&self, id: &RepositoryId) -> Option<Instant> {
        self.inner
            .lock()
            .expect("coordinator")
            .timer_started_at
            .get(id)
            .copied()
    }

    pub(crate) fn notify_all(&self) {
        self.cv.notify_all();
    }
}

/// RAII guard held for the lifetime of a user mutating operation.
pub(crate) struct UserMutationGuard {
    coordinator: Arc<AutoFetchCoordinator>,
    repository_id: RepositoryId,
    operation: Arc<str>,
    record_manual_fetch: bool,
}

impl UserMutationGuard {
    pub(crate) fn mark_manual_fetch(&mut self) {
        self.record_manual_fetch = true;
    }
}

impl Drop for UserMutationGuard {
    fn drop(&mut self) {
        let mut guard = self
            .coordinator
            .inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        // Two requests with the same name can be cancelled independently.
        guard
            .active_mutations
            .retain(|(_, name)| !Arc::ptr_eq(name, &self.operation));
        if self.record_manual_fetch
            && let Some(timer) = guard.timer_started_at.get_mut(&self.repository_id)
        {
            *timer = Instant::now();
        }
        self.coordinator.cv.notify_all();
    }
}

struct FetchInFlightGuard {
    coordinator: Arc<AutoFetchCoordinator>,
    worker_cancel: Arc<Mutex<Option<Arc<ProcessCancelToken>>>>,
}

impl Drop for FetchInFlightGuard {
    fn drop(&mut self) {
        *self
            .worker_cancel
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = None;
        let mut guard = self
            .coordinator
            .inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        guard.fetch_in_flight = false;
        guard.running_fetch = None;
        self.coordinator.cv.notify_all();
    }
}

/// Background periodic fetcher owned by an open repository tab. Dropping it
/// stops the loop, cancels any in-flight automatic fetch, and waits for its
/// worker thread to finish cleanup (AC-004).
pub(crate) struct AutoFetchWorker {
    stopped: Arc<AtomicBool>,
    emit_lock: Arc<Mutex<()>>,
    worker_cancel: Arc<Mutex<Option<Arc<ProcessCancelToken>>>>,
    coordinator: Arc<AutoFetchCoordinator>,
    join_handle: Option<JoinHandle<()>>,
}

impl std::fmt::Debug for AutoFetchWorker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AutoFetchWorker").finish_non_exhaustive()
    }
}

impl AutoFetchWorker {
    pub(super) fn start(
        repository_id: &RepositoryId,
        repo_path: PathBuf,
        runner: Arc<ProcessRunner>,
        coordinator: Arc<AutoFetchCoordinator>,
        registry_state: Weak<Mutex<RegistryState>>,
        event_sink: Arc<dyn RepositoryEventSink>,
        interval: Duration,
    ) -> Result<Self, std::io::Error> {
        let stopped = Arc::new(AtomicBool::new(false));
        let emit_lock = Arc::new(Mutex::new(()));
        let worker_cancel = Arc::new(Mutex::new(None));

        let context = WorkerContext {
            repository_id: repository_id.clone(),
            repo_path,
            runner,
            coordinator: Arc::clone(&coordinator),
            registry_state,
            event_sink,
            stopped: Arc::clone(&stopped),
            emit_lock: Arc::clone(&emit_lock),
            worker_cancel: Arc::clone(&worker_cancel),
            interval,
        };

        let join_handle = thread::Builder::new()
            .name(format!("canopy-autofetch-{}", repository_id.as_str()))
            .spawn(move || {
                run_auto_fetch_loop(&context);
            })?;

        Ok(Self {
            stopped,
            emit_lock,
            worker_cancel,
            coordinator,
            join_handle: Some(join_handle),
        })
    }
}

impl Drop for AutoFetchWorker {
    fn drop(&mut self) {
        // Set stopped and wait briefly for any active event emission to finish
        // so zero auto-fetch events fire after tab close returns (AC-004).
        self.stopped.store(true, Ordering::SeqCst);
        {
            let _emit_guard = self
                .emit_lock
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
        }
        // Synchronize with `acquire_fetch_slot` via `coordinator.inner` so a
        // newly created token or a `cv.wait*` call cannot miss the stop signal.
        let active_token = {
            let _coord_guard = self
                .coordinator
                .inner
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            let token = self
                .worker_cancel
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone();
            self.coordinator.notify_all();
            token
        };
        if let Some(token) = active_token {
            token.cancel();
        }
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.join();
        }
    }
}

struct WorkerContext {
    repository_id: RepositoryId,
    repo_path: PathBuf,
    runner: Arc<ProcessRunner>,
    coordinator: Arc<AutoFetchCoordinator>,
    registry_state: Weak<Mutex<RegistryState>>,
    event_sink: Arc<dyn RepositoryEventSink>,
    stopped: Arc<AtomicBool>,
    emit_lock: Arc<Mutex<()>>,
    worker_cancel: Arc<Mutex<Option<Arc<ProcessCancelToken>>>>,
    interval: Duration,
}

impl WorkerContext {
    fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst) || self.registry_state.strong_count() == 0
    }

    fn publish_status(&self, status: AutoFetchState) {
        let _emit_guard = self
            .emit_lock
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if self.is_stopped() {
            return;
        }
        let Some(registry_state) = self.registry_state.upgrade() else {
            return;
        };
        let event = {
            let mut guard = registry_state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if !guard.has_repository(&self.repository_id) {
                return;
            }
            guard.record_auto_fetch_status(&self.repository_id, status)
        };
        self.event_sink.emit_auto_fetch_status(&event);
    }

    fn publish_success(&self) {
        let _emit_guard = self
            .emit_lock
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if self.is_stopped() {
            return;
        }
        let Some(registry_state) = self.registry_state.upgrade() else {
            return;
        };
        let (status_event, sync_event) = {
            let mut guard = registry_state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if !guard.has_repository(&self.repository_id) {
                return;
            }
            let status_event =
                guard.record_auto_fetch_status(&self.repository_id, AutoFetchState::Idle);
            let sync_event = guard.record_sync_trigger(&self.repository_id, SyncTrigger::AutoFetch);
            (status_event, sync_event)
        };
        self.event_sink.emit_auto_fetch_status(&status_event);
        self.event_sink
            .emit_repository_changed(&RepositoryChangedEvent {
                repository_id: self.repository_id.clone(),
            });
        self.event_sink.emit_sync_triggered(&sync_event);
    }

    fn publish_failure(&self, error: crate::git::error::CommandError) {
        let _emit_guard = self
            .emit_lock
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if self.is_stopped() {
            return;
        }
        let Some(registry_state) = self.registry_state.upgrade() else {
            return;
        };
        let (status_event, sync_event) = {
            let mut guard = registry_state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if !guard.has_repository(&self.repository_id) {
                return;
            }
            let status_event = guard
                .record_auto_fetch_status(&self.repository_id, AutoFetchState::Failed { error });
            let sync_event = guard.record_sync_trigger(&self.repository_id, SyncTrigger::AutoFetch);
            (status_event, sync_event)
        };
        self.event_sink.emit_auto_fetch_status(&status_event);
        self.event_sink.emit_sync_triggered(&sync_event);
    }
}

fn acquire_fetch_slot(ctx: &WorkerContext) -> Option<Arc<ProcessCancelToken>> {
    let mut guard = ctx
        .coordinator
        .inner
        .lock()
        .unwrap_or_else(PoisonError::into_inner);

    loop {
        if ctx.is_stopped() {
            return None;
        }

        let now = Instant::now();
        let next_due = *guard
            .timer_started_at
            .entry(ctx.repository_id.clone())
            .or_insert(now)
            + ctx.interval;
        if now < next_due {
            let remaining = next_due.saturating_duration_since(now);
            let (next_guard, _) = ctx
                .coordinator
                .cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(PoisonError::into_inner);
            guard = next_guard;
            continue;
        }

        if !guard.active_mutations.is_empty() || guard.fetch_in_flight {
            guard = ctx
                .coordinator
                .cv
                .wait(guard)
                .unwrap_or_else(PoisonError::into_inner);
            continue;
        }

        if ctx.is_stopped() {
            return None;
        }
        let cancel_token = Arc::new(ProcessCancelToken::new());
        guard.fetch_in_flight = true;
        guard.running_fetch = Some(Arc::clone(&cancel_token));
        *ctx.worker_cancel
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(Arc::clone(&cancel_token));
        return Some(cancel_token);
    }
}

fn run_auto_fetch_loop(ctx: &WorkerContext) {
    while let Some(cancel_token) = acquire_fetch_slot(ctx) {
        let in_flight_guard = FetchInFlightGuard {
            coordinator: Arc::clone(&ctx.coordinator),
            worker_cancel: Arc::clone(&ctx.worker_cancel),
        };

        ctx.publish_status(AutoFetchState::Running);
        let outcome = fetch::run_cancellable_fetch(&ctx.runner, &ctx.repo_path, &cancel_token);

        let stopped = ctx.is_stopped();
        if !stopped {
            ctx.coordinator.restart_timer(&ctx.repository_id);
            match outcome {
                CancellableGitOutcome::Cancelled => {
                    // Preempted by a user mutating action (AC-080): emit no failure
                    // and schedule the next fetch for the next interval.
                    ctx.publish_status(AutoFetchState::Idle);
                }
                CancellableGitOutcome::Completed(Ok(_)) => {
                    ctx.publish_success();
                }
                CancellableGitOutcome::Completed(Err(error)) => {
                    ctx.publish_failure(error);
                }
            }
        }
        drop(in_flight_guard);

        if stopped {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_replaced_session_hands_over_its_timer_and_other_sessions_keep_theirs() {
        let coordinator = Arc::new(AutoFetchCoordinator::new());
        let [first, second, other]: [RepositoryId; 3] =
            serde_json::from_str(r#"["repo-1", "repo-2", "repo-3"]"#).expect("repository ids");
        coordinator.restart_timer(&first);
        let started_at = coordinator.timer_started_at(&first);
        assert!(started_at.is_some());
        coordinator.finish_timer(&first, Some(&second));
        assert_eq!(coordinator.timer_started_at(&second), started_at);
        assert_eq!(coordinator.timer_started_at(&first), None);
        assert_eq!(coordinator.timer_started_at(&other), None);

        thread::sleep(Duration::from_millis(2));
        let mut guard = coordinator.begin_user_mutation(&second, "fetch");
        guard.mark_manual_fetch();
        drop(guard);
        assert!(coordinator.timer_started_at(&second) > started_at);

        // A destination that already runs its own schedule keeps it.
        coordinator.restart_timer(&first);
        thread::sleep(Duration::from_millis(2));
        coordinator.restart_timer(&other);
        let own_schedule = coordinator.timer_started_at(&other);
        coordinator.finish_timer(&first, Some(&other));
        assert_eq!(coordinator.timer_started_at(&other), own_schedule);
    }
}
