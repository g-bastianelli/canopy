pub mod branches;
pub mod commit;
pub mod commit_detail;
pub mod conflicts;
pub mod environment;
pub mod graph;
pub mod history_changes;
pub mod operations;
pub mod pull_requests;
pub mod repositories;
pub mod stashes;
pub mod sync;
pub mod tabs;
pub mod working_copy;
pub mod worktrees;

use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, PoisonError};

use tauri::async_runtime::spawn_blocking;

use crate::git::error::CommandError;
use crate::git::runner::ProcessRunner;
use crate::repositories::events::RepositoryEventSink;
use crate::repositories::registry::RepositoryRegistry;
use crate::repositories::tabs::TabManager;
use crate::shell_env::{self, ShellEnv};

enum RunnerSlotState {
    Pending,
    Ready(Arc<ProcessRunner>),
    Failed(String),
}

struct RunnerSlotInner {
    state: RunnerSlotState,
    #[cfg(test)]
    pending_waiters: usize,
}

struct RunnerSlot {
    inner: Mutex<RunnerSlotInner>,
    ready: Condvar,
    #[cfg(test)]
    waiter_registered: Condvar,
}

impl RunnerSlot {
    fn new_pending() -> Self {
        Self {
            inner: Mutex::new(RunnerSlotInner {
                state: RunnerSlotState::Pending,
                #[cfg(test)]
                pending_waiters: 0,
            }),
            ready: Condvar::new(),
            #[cfg(test)]
            waiter_registered: Condvar::new(),
        }
    }

    fn try_ready_now(&self) -> Option<Result<Arc<ProcessRunner>, CommandError>> {
        let guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        match &guard.state {
            RunnerSlotState::Pending => None,
            RunnerSlotState::Ready(runner) => Some(Ok(Arc::clone(runner))),
            RunnerSlotState::Failed(message) => Some(Err(CommandError::internal(message))),
        }
    }

    fn resolve(&self, runner: Arc<ProcessRunner>) {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        guard.state = RunnerSlotState::Ready(runner);
        self.ready.notify_all();
    }

    fn fail(&self, message: impl Into<String>) {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        guard.state = RunnerSlotState::Failed(message.into());
        self.ready.notify_all();
    }

    fn wait(&self) -> Result<Arc<ProcessRunner>, CommandError> {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        #[cfg(test)]
        let mut counted_pending = false;
        let outcome = loop {
            match &guard.state {
                RunnerSlotState::Pending => {
                    #[cfg(test)]
                    if !counted_pending {
                        guard.pending_waiters += 1;
                        counted_pending = true;
                        self.waiter_registered.notify_all();
                    }
                    guard = self
                        .ready
                        .wait(guard)
                        .unwrap_or_else(PoisonError::into_inner);
                }
                RunnerSlotState::Ready(runner) => break Ok(Arc::clone(runner)),
                RunnerSlotState::Failed(message) => break Err(CommandError::internal(message)),
            }
        };
        #[cfg(test)]
        if counted_pending {
            guard.pending_waiters = guard.pending_waiters.saturating_sub(1);
        }
        outcome
    }

    #[cfg(test)]
    fn wait_for_pending_waiters(&self, expected: usize, timeout: std::time::Duration) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        let deadline = std::time::Instant::now() + timeout;
        while guard.pending_waiters < expected {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let (next_guard, _) = self
                .waiter_registered
                .wait_timeout(guard, remaining)
                .unwrap_or_else(PoisonError::into_inner);
            guard = next_guard;
        }
        true
    }
}

struct RunnerInitGuard {
    slot: Arc<RunnerSlot>,
    settled: bool,
}

impl RunnerInitGuard {
    fn new(slot: Arc<RunnerSlot>) -> Self {
        Self {
            slot,
            settled: false,
        }
    }

    fn complete(mut self, runner: Arc<ProcessRunner>) {
        self.slot.resolve(runner);
        self.settled = true;
    }
}

impl Drop for RunnerInitGuard {
    fn drop(&mut self) {
        if !self.settled {
            self.slot
                .fail("Startup executable detection failed unexpectedly.");
        }
    }
}

/// Managed Tauri state shared across all backend commands.
pub(crate) struct BackendState {
    runner_slot: Arc<RunnerSlot>,
    repositories: Arc<RepositoryRegistry>,
    tabs: Arc<TabManager>,
}

impl BackendState {
    pub(crate) fn new_pending() -> Self {
        Self {
            runner_slot: Arc::new(RunnerSlot::new_pending()),
            repositories: Arc::new(RepositoryRegistry::new()),
            tabs: Arc::new(TabManager::new()),
        }
    }

    /// Probes the login shell and validates executables on a worker thread so
    /// the UI window can open immediately without blocking on subprocesses.
    pub(crate) fn start_startup_detection(&self, log_dir: Option<PathBuf>) {
        let slot = Arc::clone(&self.runner_slot);
        spawn_blocking(move || {
            let guard = RunnerInitGuard::new(slot);
            let shell_env = ShellEnv::detect();
            if let Some(dir) = log_dir {
                shell_env::write_startup_log(&dir, &shell_env.info());
            }
            let runner = Arc::new(ProcessRunner::new(Arc::new(shell_env)));
            guard.complete(runner);
        });
    }

    pub(crate) async fn runner(&self) -> Result<Arc<ProcessRunner>, CommandError> {
        if let Some(immediate) = self.runner_slot.try_ready_now() {
            return immediate;
        }
        let slot = Arc::clone(&self.runner_slot);
        spawn_blocking(move || slot.wait())
            .await
            .map_err(|error| CommandError::internal(format!("Backend worker failed: {error}")))?
    }

    pub(crate) fn configure_event_sink(&self, sink: Arc<dyn RepositoryEventSink>) {
        self.repositories.set_event_sink(sink);
    }

    pub(crate) fn repositories(&self) -> &Arc<RepositoryRegistry> {
        &self.repositories
    }

    pub(crate) fn configure_tab_persistence(&self, path: PathBuf) {
        self.tabs.set_persistence_path(path);
    }

    pub(crate) fn set_tab_persistence_unavailable(&self, message: String) {
        self.tabs.set_persistence_error(message);
    }

    pub(crate) fn tabs(&self) -> &Arc<TabManager> {
        &self.tabs
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::{PathSource, ResolvedExecutables};
    use std::ffi::OsString;

    #[test]
    fn runner_waits_for_background_resolution_and_unblocks_all_callers() {
        use std::sync::mpsc;
        use std::time::Duration;

        tauri::async_runtime::block_on(async {
            let state = Arc::new(BackendState::new_pending());
            let first_state = Arc::clone(&state);
            let second_state = Arc::clone(&state);
            let (tx, rx) = mpsc::channel();
            let first_tx = tx.clone();
            let second_tx = tx;

            tauri::async_runtime::spawn(async move {
                let _ = first_tx.send(first_state.runner().await);
            });
            tauri::async_runtime::spawn(async move {
                let _ = second_tx.send(second_state.runner().await);
            });

            let wait_timeout = Duration::from_secs(5);
            assert!(
                state.runner_slot.wait_for_pending_waiters(2, wait_timeout),
                "both callers must reach the pending wait before resolving"
            );

            let env = ShellEnv::with_executables(
                OsString::from("/usr/bin"),
                PathSource::InheritedFallback,
                ResolvedExecutables::default(),
            );
            state
                .runner_slot
                .resolve(Arc::new(ProcessRunner::new(Arc::new(env))));

            let first_runner = rx
                .recv_timeout(wait_timeout)
                .expect("first waiter must wake within timeout")
                .expect("first ok");
            let second_runner = rx
                .recv_timeout(wait_timeout)
                .expect("second waiter must wake within timeout")
                .expect("second ok");
            assert_eq!(
                first_runner.shell_env().path_source(),
                PathSource::InheritedFallback
            );
            assert!(Arc::ptr_eq(&first_runner, &second_runner));
        });
    }

    #[test]
    fn runner_reports_error_when_startup_guard_drops_without_completing() {
        tauri::async_runtime::block_on(async {
            let state = Arc::new(BackendState::new_pending());
            let guard = RunnerInitGuard::new(Arc::clone(&state.runner_slot));
            drop(guard);

            let outcome = state.runner().await;
            assert!(
                matches!(
                    outcome,
                    Err(ref err) if err.message.contains("Startup executable detection failed")
                ),
                "aborted startup probe must return error"
            );
        });
    }
}
