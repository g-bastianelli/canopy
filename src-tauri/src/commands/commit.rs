use std::sync::Arc;

use tauri::{AppHandle, State};

use crate::commands::BackendState;
use crate::git::commit::{self, AmendContext, CommitResult};
use crate::git::error::CommandError;
use crate::git::runner::ProcessRunner;
use crate::repositories::events::{RepositoryEventSink, TauriEventSink};
use crate::repositories::registry::{RepositoryId, RepositoryRegistry};

pub(crate) async fn get_amend_context_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
) -> Result<AmendContext, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_read_operation(repository_id, move |repo_path| {
            commit::read_amend_context(&runner, &repo_path)
        })
        .await
}

pub(crate) struct CommitRequest {
    pub(crate) summary: String,
    pub(crate) description: String,
    pub(crate) amend: bool,
    pub(crate) expected_head_hash: Option<String>,
}

pub(crate) async fn create_commit_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    request: CommitRequest,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<CommitResult, CommandError> {
    let runner = Arc::clone(runner);
    let operation = if request.amend {
        "amend commit"
    } else {
        "commit"
    };
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            commit::run_commit(
                &runner,
                &repo_path,
                &request.summary,
                &request.description,
                request.amend,
                request.expected_head_hash.as_deref(),
            )
        })
        .await
}

/// Reads whether amending `HEAD` is available, `HEAD`'s commit message, and
/// whether `HEAD` is already on the current branch's upstream (AC-097, AC-099, AC-100).
#[tauri::command]
pub(crate) async fn get_amend_context(
    repository_id: RepositoryId,
    state: State<'_, BackendState>,
) -> Result<AmendContext, CommandError> {
    let runner = state.runner().await?;
    get_amend_context_inner(&runner, state.repositories(), &repository_id).await
}

/// Creates or amends a commit through the per-repository mutating-operation
/// entry point (AC-023, AC-025, AC-071, AC-093, AC-098).
#[tauri::command]
pub(crate) async fn create_commit(
    repository_id: RepositoryId,
    summary: String,
    description: String,
    amend: bool,
    expected_head_hash: Option<String>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<CommitResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    create_commit_inner(
        &runner,
        state.repositories(),
        &repository_id,
        CommitRequest {
            summary,
            description,
            amend,
            expected_head_hash,
        },
        &events,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::GitRunMode;
    use crate::repositories::events::{
        OperationFinishedEvent, OperationStartedEvent, RepositoryChangedEvent,
    };
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::sync::{Mutex, PoisonError};
    use std::time::{Duration, Instant};
    use tempfile::TempDir;

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum RecordedOpEvent {
        Started(RepositoryId, String),
        Finished(RepositoryId, String, bool),
    }

    #[derive(Default)]
    struct TestEventSink {
        events: Mutex<Vec<RecordedOpEvent>>,
    }

    impl TestEventSink {
        fn snapshot(&self) -> Vec<RecordedOpEvent> {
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
                .push(RecordedOpEvent::Started(
                    payload.repository_id.clone(),
                    payload.operation.clone(),
                ));
        }

        fn emit_operation_finished(&self, payload: &OperationFinishedEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedOpEvent::Finished(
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

    fn init_repo(runner: &ProcessRunner, dir: &Path) -> String {
        fs::create_dir_all(dir).expect("create repo dir");
        runner
            .run_git(dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "user.name", "Canopy Test"],
            )
            .expect("set user.name");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "user.email", "test@example.com"],
            )
            .expect("set user.email");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "commit.gpgsign", "false"],
            )
            .expect("disable gpgsign");
        fs::write(dir.join("file.txt"), "hello\n").expect("write file");
        runner
            .run_git(dir, GitRunMode::Mutation, ["add", "file.txt"])
            .expect("git add");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["-c", "core.hooksPath=/dev/null", "commit", "-m", "initial"],
            )
            .expect("git commit");
        let out = runner
            .run_git(dir, GitRunMode::Read, ["rev-parse", "HEAD"])
            .expect("rev-parse HEAD");
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    fn install_blocking_pre_commit_hook(
        runner: &ProcessRunner,
        repo_dir: &Path,
        started_marker: &Path,
        release_marker: &Path,
    ) {
        let hooks_dir = repo_dir.join(".git").join("hooks");
        fs::create_dir_all(&hooks_dir).expect("create hooks dir");
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["config", "core.hooksPath", &hooks_dir.to_string_lossy()],
            )
            .expect("pin core.hooksPath");
        let hook_path = hooks_dir.join("pre-commit");
        let hook_script = format!(
            r#"#!/bin/sh
touch '{}'
i=0
while [ ! -f '{}' ] && [ "$i" -lt 500 ]; do
  sleep 0.01
  i=$((i + 1))
done
exit 0
"#,
            started_marker.display(),
            release_marker.display()
        );
        fs::write(&hook_path, hook_script).expect("write hook");
        let mut perms = fs::metadata(&hook_path)
            .expect("hook metadata")
            .permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&hook_path, perms).expect("chmod hook");
    }

    fn wait_for_marker(marker: &Path) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !marker.exists() {
            assert!(
                Instant::now() < deadline,
                "pre-commit hook did not start within timeout"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn slow_pre_commit_hook_holds_operation_lock_and_emits_operation_events() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let repositories = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            let initial_hash = init_repo(&runner, &repo_dir);

            fs::write(repo_dir.join("file.txt"), "updated\n").expect("update file");
            runner
                .run_git(&repo_dir, GitRunMode::Mutation, ["add", "file.txt"])
                .expect("stage update");

            let started_marker = temp.path().join("commit-hook-started");
            let release_marker = temp.path().join("commit-hook-release");
            install_blocking_pre_commit_hook(&runner, &repo_dir, &started_marker, &release_marker);

            let session = repositories
                .open(&runner, repo_dir)
                .await
                .expect("open repo");
            let test_sink = Arc::new(TestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();

            let (cr, crep, csink, cid) = (
                Arc::clone(&runner),
                Arc::clone(&repositories),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let commit_handle = tauri::async_runtime::spawn(async move {
                create_commit_inner(
                    &cr,
                    &crep,
                    &cid,
                    CommitRequest {
                        summary: "feat: slow hook commit".to_owned(),
                        description: String::new(),
                        amend: false,
                        expected_head_hash: None,
                    },
                    &csink,
                )
                .await
            });
            wait_for_marker(&started_marker);

            assert!(repositories.is_operation_locked(&session.id));
            assert_eq!(
                test_sink.snapshot(),
                vec![RecordedOpEvent::Started(
                    session.id.clone(),
                    "commit".to_owned(),
                )]
            );

            // Concurrent read (`get_amend_context_inner`) succeeds while commit lock is held.
            let context = get_amend_context_inner(&runner, &repositories, &session.id)
                .await
                .expect("concurrent amend context read succeeds");
            assert_eq!(
                context,
                AmendContext::Available {
                    head_hash: initial_hash.clone(),
                    summary: "initial".to_owned(),
                    description: String::new(),
                    on_upstream: false,
                    upstream_name: None,
                }
            );

            fs::write(&release_marker, b"go").expect("write release marker");
            let result = commit_handle
                .await
                .expect("join commit")
                .expect("commit succeeds");
            assert!(!result.amended);
            assert_ne!(result.hash, initial_hash);
            assert!(!repositories.is_operation_locked(&session.id));
            assert_eq!(
                test_sink.snapshot(),
                vec![
                    RecordedOpEvent::Started(session.id.clone(), "commit".to_owned()),
                    RecordedOpEvent::Finished(session.id.clone(), "commit".to_owned(), true),
                ]
            );
        });
    }
}
