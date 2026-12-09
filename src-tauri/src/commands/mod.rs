pub mod environment;
pub mod repositories;

use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, PoisonError};

use tauri::async_runtime::spawn_blocking;

use crate::git::error::CommandError;
use crate::git::runner::ProcessRunner;
use crate::repositories::registry::RepositoryRegistry;
use crate::shell_env::{self, ShellEnv};

enum RunnerSlotState {
    Pending,
    Ready(Arc<ProcessRunner>),
    Failed(String),
}

struct RunnerSlot {
    state: Mutex<RunnerSlotState>,
    ready: Condvar,
}

impl RunnerSlot {
    fn new_pending() -> Self {
        Self {
            state: Mutex::new(RunnerSlotState::Pending),
            ready: Condvar::new(),
        }
    }

    fn try_ready_now(&self) -> Option<Result<Arc<ProcessRunner>, CommandError>> {
        let guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        match &*guard {
            RunnerSlotState::Pending => None,
            RunnerSlotState::Ready(runner) => Some(Ok(Arc::clone(runner))),
            RunnerSlotState::Failed(message) => Some(Err(CommandError::internal(message))),
        }
    }

    fn resolve(&self, runner: Arc<ProcessRunner>) {
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        *guard = RunnerSlotState::Ready(runner);
        self.ready.notify_all();
    }

    fn fail(&self, message: impl Into<String>) {
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        *guard = RunnerSlotState::Failed(message.into());
        self.ready.notify_all();
    }

    fn wait(&self) -> Result<Arc<ProcessRunner>, CommandError> {
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        loop {
            match &*guard {
                RunnerSlotState::Pending => {
                    guard = self
                        .ready
                        .wait(guard)
                        .unwrap_or_else(PoisonError::into_inner);
                }
                RunnerSlotState::Ready(runner) => return Ok(Arc::clone(runner)),
                RunnerSlotState::Failed(message) => return Err(CommandError::internal(message)),
            }
        }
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
}

impl BackendState {
    pub(crate) fn new_pending() -> Self {
        Self {
            runner_slot: Arc::new(RunnerSlot::new_pending()),
            repositories: Arc::new(RepositoryRegistry::new()),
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

    pub(crate) fn repositories(&self) -> &Arc<RepositoryRegistry> {
        &self.repositories
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::{PathSource, ResolvedExecutables};
    use std::ffi::OsString;

    #[test]
    fn runner_waits_for_background_resolution_and_unblocks_all_callers() {
        tauri::async_runtime::block_on(async {
            let state = Arc::new(BackendState::new_pending());
            let first_state = Arc::clone(&state);
            let second_state = Arc::clone(&state);

            let first = tauri::async_runtime::spawn(async move { first_state.runner().await });
            let second = tauri::async_runtime::spawn(async move { second_state.runner().await });

            let env = ShellEnv::with_executables(
                OsString::from("/usr/bin"),
                PathSource::InheritedFallback,
                ResolvedExecutables::default(),
            );
            state
                .runner_slot
                .resolve(Arc::new(ProcessRunner::new(Arc::new(env))));

            let first_runner = first.await.expect("join first").expect("first ok");
            let second_runner = second.await.expect("join second").expect("second ok");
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
