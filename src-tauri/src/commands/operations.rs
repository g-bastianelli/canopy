use std::sync::Arc;

use tauri::{AppHandle, State};

use crate::commands::BackendState;
use crate::git::error::CommandError;
use crate::git::operations::{
    OperationActionResult, abort_operation as abort_repo_operation,
    continue_operation as continue_repo_operation, skip_operation as skip_repo_operation,
};
use crate::git::runner::ProcessRunner;
use crate::git::status::RepositoryOperation;
use crate::repositories::events::{RepositoryEventSink, TauriEventSink};
use crate::repositories::registry::{RepositoryId, RepositoryRegistry};

fn operation_name_for_action(
    prefix: &str,
    expected_operation: Option<RepositoryOperation>,
) -> String {
    match expected_operation {
        Some(RepositoryOperation::Merge) => format!("{prefix} merge"),
        Some(RepositoryOperation::Rebase) => format!("{prefix} rebase"),
        Some(RepositoryOperation::CherryPick) => format!("{prefix} cherry-pick"),
        Some(RepositoryOperation::None) | None => format!("{prefix} operation"),
    }
}

pub(crate) async fn continue_operation_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    expected_operation: Option<RepositoryOperation>,
    expected_operation_identity: Option<String>,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<OperationActionResult, CommandError> {
    let runner = Arc::clone(runner);
    let label = operation_name_for_action("continue", expected_operation);
    repositories
        .run_mutating_operation(repository_id, label, events, move |repo_path| {
            continue_repo_operation(
                &runner,
                &repo_path,
                expected_operation,
                expected_operation_identity.as_deref(),
            )
        })
        .await
}

pub(crate) async fn skip_operation_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    expected_operation: Option<RepositoryOperation>,
    expected_operation_identity: Option<String>,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<OperationActionResult, CommandError> {
    let runner = Arc::clone(runner);
    let label = operation_name_for_action("skip", expected_operation);
    repositories
        .run_mutating_operation(repository_id, label, events, move |repo_path| {
            skip_repo_operation(
                &runner,
                &repo_path,
                expected_operation,
                expected_operation_identity.as_deref(),
            )
        })
        .await
}

pub(crate) async fn abort_operation_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    expected_operation: Option<RepositoryOperation>,
    expected_operation_identity: Option<String>,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<OperationActionResult, CommandError> {
    let runner = Arc::clone(runner);
    let label = operation_name_for_action("abort", expected_operation);
    repositories
        .run_mutating_operation(repository_id, label, events, move |repo_path| {
            abort_repo_operation(
                &runner,
                &repo_path,
                expected_operation,
                expected_operation_identity.as_deref(),
            )
        })
        .await
}

/// Continues an active merge, rebase, or cherry-pick through the per-repository
/// mutating operation entry point (AC-078, AC-079, AC-071, AC-093).
#[tauri::command]
pub(crate) async fn continue_operation(
    repository_id: RepositoryId,
    expected_operation: Option<RepositoryOperation>,
    expected_operation_identity: Option<String>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<OperationActionResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    continue_operation_inner(
        &runner,
        state.repositories(),
        &repository_id,
        expected_operation,
        expected_operation_identity,
        &events,
    )
    .await
}

/// Skips the current empty commit in a rebase or cherry-pick through the
/// per-repository mutating operation entry point (AC-092, AC-071, AC-093).
#[tauri::command]
pub(crate) async fn skip_operation(
    repository_id: RepositoryId,
    expected_operation: Option<RepositoryOperation>,
    expected_operation_identity: Option<String>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<OperationActionResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    skip_operation_inner(
        &runner,
        state.repositories(),
        &repository_id,
        expected_operation,
        expected_operation_identity,
        &events,
    )
    .await
}

/// Aborts an active merge, rebase, or cherry-pick through the per-repository
/// mutating operation entry point (AC-063, AC-071, AC-093).
#[tauri::command]
pub(crate) async fn abort_operation(
    repository_id: RepositoryId,
    expected_operation: Option<RepositoryOperation>,
    expected_operation_identity: Option<String>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<OperationActionResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    abort_operation_inner(
        &runner,
        state.repositories(),
        &repository_id,
        expected_operation,
        expected_operation_identity,
        &events,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::operations::OperationActionOutcome;
    use crate::git::runner::GitRunMode;
    use crate::repositories::events::{
        AutoFetchState, AutoFetchStatusEvent, OperationFinishedEvent, OperationStartedEvent,
        RepositoryChangedEvent,
    };
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::ffi::OsStr;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, PoisonError};
    use std::time::{Duration, Instant};
    use tempfile::TempDir;

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum RecordedEvent {
        OpStarted(RepositoryId, String),
        OpFinished(RepositoryId, String, bool),
        AutoFetch(RepositoryId, AutoFetchState),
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
        fn emit_repository_changed(&self, _payload: &RepositoryChangedEvent) {}

        fn emit_operation_started(&self, payload: &OperationStartedEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedEvent::OpStarted(
                    payload.repository_id.clone(),
                    payload.operation.clone(),
                ));
        }

        fn emit_operation_finished(&self, payload: &OperationFinishedEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedEvent::OpFinished(
                    payload.repository_id.clone(),
                    payload.operation.clone(),
                    payload.succeeded,
                ));
        }

        fn emit_auto_fetch_status(&self, payload: &AutoFetchStatusEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedEvent::AutoFetch(
                    payload.repository_id.clone(),
                    payload.status.clone(),
                ));
        }
    }

    fn real_git_runner() -> Arc<ProcessRunner> {
        let env = ShellEnv::detect();
        assert!(env.executable(ExecutableKind::Git).is_some());
        Arc::new(ProcessRunner::new(Arc::new(env)))
    }

    fn git_run<I, S>(runner: &ProcessRunner, dir: &Path, args: I)
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        runner
            .run_git(dir, GitRunMode::Mutation, args)
            .expect("git command succeeds");
    }

    fn wait_for_condition(timeout: Duration, description: &str, mut cond: impl FnMut() -> bool) {
        let deadline = Instant::now() + timeout;
        while !cond() {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for: {description}"
            );
            std::thread::sleep(Duration::from_millis(15));
        }
    }

    fn setup_resolved_merge_with_blocking_hook(
        runner: &ProcessRunner,
        repo_dir: &Path,
        started_marker: &Path,
        release_marker: &Path,
    ) {
        fs::create_dir_all(repo_dir).expect("create repo");
        git_run(runner, repo_dir, ["init", "-b", "main"]);
        git_run(runner, repo_dir, ["config", "core.hooksPath", "/dev/null"]);
        git_run(runner, repo_dir, ["config", "commit.gpgsign", "false"]);
        git_run(runner, repo_dir, ["config", "user.name", "Canopy Test"]);
        git_run(
            runner,
            repo_dir,
            ["config", "user.email", "test@example.com"],
        );

        fs::write(repo_dir.join("shared.txt"), "base\n").expect("write base");
        git_run(runner, repo_dir, ["add", "shared.txt"]);
        git_run(runner, repo_dir, ["commit", "-m", "base"]);

        git_run(runner, repo_dir, ["checkout", "-b", "topic"]);
        fs::write(repo_dir.join("shared.txt"), "topic\n").expect("write topic");
        git_run(runner, repo_dir, ["add", "shared.txt"]);
        git_run(runner, repo_dir, ["commit", "-m", "topic"]);

        git_run(runner, repo_dir, ["checkout", "main"]);
        fs::write(repo_dir.join("shared.txt"), "main\n").expect("write main");
        git_run(runner, repo_dir, ["add", "shared.txt"]);
        git_run(runner, repo_dir, ["commit", "-m", "main"]);

        let merge_out = runner
            .run_git_output(repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("start merge");
        assert!(!merge_out.success);
        fs::write(repo_dir.join("shared.txt"), "resolved\n").expect("resolve");
        git_run(runner, repo_dir, ["add", "shared.txt"]);

        let hooks_dir = repo_dir.join(".git/hooks");
        fs::create_dir_all(&hooks_dir).expect("create hooks dir");
        git_run(
            runner,
            repo_dir,
            ["config", "core.hooksPath", &hooks_dir.to_string_lossy()],
        );
        let hook_path = hooks_dir.join("pre-commit");
        let hook_script = format!(
            "#!/bin/sh\ntouch '{}'\ni=0\nwhile [ ! -f '{}' ] && [ \"$i\" -lt 500 ]; do\n  sleep 0.01\n  i=$((i + 1))\ndone\nexit 0\n",
            started_marker.display(),
            release_marker.display()
        );
        fs::write(&hook_path, hook_script).expect("write hook");
        let mut perms = fs::metadata(&hook_path).expect("stat hook").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&hook_path, perms).expect("chmod hook");
    }

    #[test]
    fn continue_holds_operation_lock_emits_events_and_delays_auto_fetch() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            let started_marker = temp.path().join("hook-started");
            let release_marker = temp.path().join("hook-release");
            setup_resolved_merge_with_blocking_hook(
                &runner,
                &repo_dir,
                &started_marker,
                &release_marker,
            );

            let test_sink = Arc::new(TestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let repositories = Arc::new(RepositoryRegistry::with_event_sink_and_interval(
                Arc::clone(&sink),
                Duration::from_millis(80),
            ));
            let session = repositories
                .open(&runner, repo_dir.clone())
                .await
                .expect("open session");

            let (r1, rep1, s1, id1) = (
                Arc::clone(&runner),
                Arc::clone(&repositories),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let continue_handle = tauri::async_runtime::spawn(async move {
                continue_operation_inner(
                    &r1,
                    &rep1,
                    &id1,
                    Some(RepositoryOperation::Merge),
                    None,
                    &s1,
                )
                .await
            });

            wait_for_condition(Duration::from_secs(5), "pre-commit hook starts", || {
                started_marker.exists()
            });

            // Wait past the auto-fetch interval while continue holds the lock (AC-071).
            std::thread::sleep(Duration::from_millis(160));
            assert!(
                !test_sink
                    .snapshot()
                    .iter()
                    .any(|ev| matches!(ev, RecordedEvent::AutoFetch(_, AutoFetchState::Running))),
                "auto-fetch must wait while continue_operation is running"
            );
            assert!(test_sink.snapshot().contains(&RecordedEvent::OpStarted(
                session.id.clone(),
                "continue merge".to_owned(),
            )));

            // A concurrent abort_operation waits on the operation lock and runs only after continue finishes.
            let abort_finished = Arc::new(AtomicBool::new(false));
            let (r2, rep2, s2, id2, af2) = (
                Arc::clone(&runner),
                Arc::clone(&repositories),
                Arc::clone(&sink),
                session.id.clone(),
                Arc::clone(&abort_finished),
            );
            let abort_handle = tauri::async_runtime::spawn(async move {
                let outcome = abort_operation_inner(&r2, &rep2, &id2, None, None, &s2).await;
                af2.store(true, Ordering::SeqCst);
                outcome
            });
            std::thread::sleep(Duration::from_millis(40));
            assert!(!abort_finished.load(Ordering::SeqCst));

            fs::write(&release_marker, b"go").expect("release hook");
            let continue_res = continue_handle
                .await
                .expect("join continue")
                .expect("continue succeeds");
            assert_eq!(continue_res.outcome, OperationActionOutcome::Completed);

            // Now abort sees no operation in progress and returns a clean error without losing the merge commit.
            let abort_err = abort_handle
                .await
                .expect("join abort")
                .expect_err("abort after completion must fail");
            assert!(
                abort_err
                    .message
                    .contains("no merge, rebase, or cherry-pick")
            );

            assert!(test_sink.snapshot().contains(&RecordedEvent::OpFinished(
                session.id.clone(),
                "continue merge".to_owned(),
                true,
            )));
        });
    }
}
