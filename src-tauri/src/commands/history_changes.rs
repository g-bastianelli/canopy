use std::sync::Arc;

use tauri::{AppHandle, State};

use crate::commands::BackendState;
use crate::git::error::CommandError;
use crate::git::history_changes::{self, RebasePlan};
use crate::git::operations::OperationActionResult;
use crate::git::runner::ProcessRunner;
use crate::repositories::events::{RepositoryEventSink, TauriEventSink};
use crate::repositories::registry::{RepositoryId, RepositoryRegistry};

fn short_ref_name(branch_ref: &str) -> &str {
    branch_ref
        .strip_prefix("refs/heads/")
        .or_else(|| branch_ref.strip_prefix("refs/remotes/"))
        .unwrap_or(branch_ref)
}

pub(crate) async fn merge_branch_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    branch_ref: String,
    expected_oid: String,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<OperationActionResult, CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!("merge {}", short_ref_name(&branch_ref));
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            history_changes::merge_branch(&runner, &repo_path, &branch_ref, &expected_oid)
        })
        .await
}

pub(crate) struct RebaseRequest {
    pub(crate) onto_ref: String,
    pub(crate) expected_head_oid: String,
    pub(crate) expected_onto_oid: String,
    pub(crate) expected_upstream_commit_count: u32,
}

pub(crate) async fn rebase_current_branch_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    request: RebaseRequest,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<OperationActionResult, CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!("rebase onto {}", short_ref_name(&request.onto_ref));
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            history_changes::rebase_current_branch(
                &runner,
                &repo_path,
                &request.onto_ref,
                &request.expected_head_oid,
                &request.expected_onto_oid,
                request.expected_upstream_commit_count,
            )
        })
        .await
}

pub(crate) async fn cherry_pick_commit_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    commit: String,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<OperationActionResult, CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!("cherry-pick {}", commit.get(..7).unwrap_or(&commit));
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            history_changes::cherry_pick_commit(&runner, &repo_path, &commit)
        })
        .await
}

/// Merges a branch into the current branch without opening an editor, through
/// the per-repository mutating operation entry point (AC-055, AC-071, AC-093).
#[tauri::command]
pub(crate) async fn merge_branch(
    repository_id: RepositoryId,
    branch_ref: String,
    expected_oid: String,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<OperationActionResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    merge_branch_inner(
        &runner,
        state.repositories(),
        &repository_id,
        branch_ref,
        expected_oid,
        &events,
    )
    .await
}

/// Reads what rebasing the current branch would replay so the UI can warn
/// before starting (AC-091, AC-061).
#[tauri::command]
pub(crate) async fn inspect_rebase(
    repository_id: RepositoryId,
    onto_ref: String,
    state: State<'_, BackendState>,
) -> Result<RebasePlan, CommandError> {
    let runner = state.runner().await?;
    state
        .repositories()
        .run_read_operation(&repository_id, move |repo_path| {
            history_changes::inspect_rebase(&runner, &repo_path, &onto_ref)
        })
        .await
}

/// Rebases the current branch onto another branch through the per-repository
/// mutating operation entry point (AC-056, AC-071, AC-093).
#[tauri::command]
pub(crate) async fn rebase_current_branch(
    repository_id: RepositoryId,
    onto_ref: String,
    expected_head_oid: String,
    expected_onto_oid: String,
    expected_upstream_commit_count: u32,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<OperationActionResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    rebase_current_branch_inner(
        &runner,
        state.repositories(),
        &repository_id,
        RebaseRequest {
            onto_ref,
            expected_head_oid,
            expected_onto_oid,
            expected_upstream_commit_count,
        },
        &events,
    )
    .await
}

/// Cherry-picks one non-merge commit onto the current branch through the
/// per-repository mutating operation entry point (AC-057, AC-077, AC-071).
#[tauri::command]
pub(crate) async fn cherry_pick_commit(
    repository_id: RepositoryId,
    commit: String,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<OperationActionResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    cherry_pick_commit_inner(
        &runner,
        state.repositories(),
        &repository_id,
        commit,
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

    fn git_run<I, S>(runner: &ProcessRunner, dir: &Path, args: I) -> String
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let out = runner
            .run_git(dir, GitRunMode::Mutation, args)
            .expect("git command succeeds");
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    fn wait_for(timeout: Duration, description: &str, mut cond: impl FnMut() -> bool) {
        let deadline = Instant::now() + timeout;
        while !cond() {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for: {description}"
            );
            std::thread::sleep(Duration::from_millis(15));
        }
    }

    #[test]
    fn merge_holds_operation_lock_emits_events_and_delays_auto_fetch() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("create repo");
            git_run(&runner, &repo_dir, ["init", "-b", "main"]);
            git_run(
                &runner,
                &repo_dir,
                ["config", "core.hooksPath", "/dev/null"],
            );
            git_run(&runner, &repo_dir, ["config", "commit.gpgsign", "false"]);
            git_run(&runner, &repo_dir, ["config", "user.name", "Canopy Test"]);
            git_run(
                &runner,
                &repo_dir,
                ["config", "user.email", "test@example.com"],
            );

            fs::write(repo_dir.join("base.txt"), "base\n").expect("write base");
            git_run(&runner, &repo_dir, ["add", "base.txt"]);
            git_run(&runner, &repo_dir, ["commit", "-m", "base"]);

            git_run(&runner, &repo_dir, ["switch", "-c", "topic"]);
            fs::write(repo_dir.join("topic.txt"), "topic\n").expect("write topic");
            git_run(&runner, &repo_dir, ["add", "topic.txt"]);
            git_run(&runner, &repo_dir, ["commit", "-m", "topic"]);
            let topic_tip = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

            git_run(&runner, &repo_dir, ["switch", "main"]);
            fs::write(repo_dir.join("main.txt"), "main\n").expect("write main");
            git_run(&runner, &repo_dir, ["add", "main.txt"]);
            git_run(&runner, &repo_dir, ["commit", "-m", "main"]);

            // Block inside pre-merge-commit so merge stays active across an auto-fetch interval (AC-071).
            let started_marker = temp.path().join("hook-started");
            let release_marker = temp.path().join("hook-release");
            let hooks_dir = repo_dir.join(".git/hooks");
            fs::create_dir_all(&hooks_dir).expect("create hooks dir");
            git_run(
                &runner,
                &repo_dir,
                ["config", "core.hooksPath", &hooks_dir.to_string_lossy()],
            );
            let hook_path = hooks_dir.join("pre-merge-commit");
            let hook_script = format!(
                "#!/bin/sh\ntouch '{}'\ni=0\nwhile [ ! -f '{}' ] && [ \"$i\" -lt 500 ]; do\n  sleep 0.01\n  i=$((i + 1))\ndone\nexit 0\n",
                started_marker.display(),
                release_marker.display()
            );
            fs::write(&hook_path, hook_script).expect("write hook");
            let mut perms = fs::metadata(&hook_path).expect("stat hook").permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&hook_path, perms).expect("chmod hook");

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

            let (r1, rep1, s1, id1, tip1) = (
                Arc::clone(&runner),
                Arc::clone(&repositories),
                Arc::clone(&sink),
                session.id.clone(),
                topic_tip.clone(),
            );
            let merge_handle = tauri::async_runtime::spawn(async move {
                merge_branch_inner(&r1, &rep1, &id1, "refs/heads/topic".to_owned(), tip1, &s1).await
            });

            wait_for(
                Duration::from_secs(5),
                "pre-merge-commit hook starts",
                || started_marker.exists(),
            );

            std::thread::sleep(Duration::from_millis(160));
            let during = test_sink.snapshot();
            assert!(
                !during
                    .iter()
                    .any(|ev| matches!(ev, RecordedEvent::AutoFetch(_, AutoFetchState::Running))),
                "auto-fetch must wait while merge_branch is running"
            );
            assert!(during.contains(&RecordedEvent::OpStarted(
                session.id.clone(),
                "merge topic".to_owned(),
            )));

            fs::write(&release_marker, b"go").expect("release hook");
            let merge_res = merge_handle
                .await
                .expect("join merge")
                .expect("merge succeeds");
            assert_eq!(merge_res.outcome, OperationActionOutcome::Completed);

            assert!(test_sink.snapshot().contains(&RecordedEvent::OpFinished(
                session.id.clone(),
                "merge topic".to_owned(),
                true,
            )));
        });
    }
}
