use std::sync::Arc;

use tauri::{AppHandle, State};

use crate::commands::BackendState;
use crate::git::conflicts::{
    ConflictFile, ConflictResolution, ResolveConflictResult, read_conflict_file,
    resolve_conflict_file as resolve_conflict_in_repo,
};
use crate::git::error::CommandError;
use crate::git::runner::ProcessRunner;
use crate::repositories::events::{RepositoryEventSink, TauriEventSink};
use crate::repositories::registry::{RepositoryId, RepositoryRegistry};

pub(crate) async fn resolve_conflict_file_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    path_bytes: Vec<u8>,
    expected_version: String,
    resolution: ConflictResolution,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<ResolveConflictResult, CommandError> {
    let runner = Arc::clone(runner);
    let display_path = String::from_utf8_lossy(&path_bytes).into_owned();
    let operation = format!("resolve {display_path}");
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            resolve_conflict_in_repo(
                &runner,
                &repo_path,
                &path_bytes,
                &expected_version,
                &resolution,
            )
        })
        .await
}

/// Reads index stages, aligned three-pane segments, and D18 labels for one
/// conflicted file without acquiring the mutating-operation lock.
#[tauri::command]
pub(crate) async fn get_conflict_file(
    repository_id: RepositoryId,
    path_bytes: Vec<u8>,
    state: State<'_, BackendState>,
) -> Result<ConflictFile, CommandError> {
    let runner = state.runner().await?;
    state
        .repositories()
        .run_read_operation(&repository_id, move |repo_path| {
            read_conflict_file(&runner, &repo_path, &path_bytes)
        })
        .await
}

/// Applies a conflict resolution, writes/stages the result, and runs through
/// the per-repository mutating-operation entry point (AC-067, AC-069, AC-071).
#[tauri::command]
pub(crate) async fn resolve_conflict_file(
    repository_id: RepositoryId,
    path_bytes: Vec<u8>,
    expected_version: String,
    resolution: ConflictResolution,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<ResolveConflictResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    resolve_conflict_file_inner(
        &runner,
        state.repositories(),
        &repository_id,
        path_bytes,
        expected_version,
        resolution,
        &events,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::error::FailureClass;
    use crate::git::runner::GitRunMode;
    use crate::repositories::events::{
        OperationFinishedEvent, OperationStartedEvent, RepositoryChangedEvent,
    };
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::ffi::OsStr;
    use std::fs;
    use std::path::Path;
    use std::sync::{Mutex, PoisonError};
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

    fn git_run<I, S>(runner: &ProcessRunner, dir: &Path, args: I)
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        runner
            .run_git(dir, GitRunMode::Mutation, args)
            .expect("git command succeeds");
    }

    fn init_conflict_repo(runner: &ProcessRunner, repo_dir: &Path) {
        fs::create_dir_all(repo_dir).expect("create repo dir");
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
            .expect("run merge");
        assert!(!merge_out.success);
    }

    #[test]
    fn resolve_conflict_runs_through_operation_lock_and_respects_index_lock() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let repositories = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            init_conflict_repo(&runner, &repo_dir);

            let session = repositories
                .open(&runner, repo_dir.clone())
                .await
                .expect("open session");
            let sink = Arc::new(TestEventSink::default());
            let events: Arc<dyn RepositoryEventSink> = sink.clone();

            let loaded =
                read_conflict_file(&runner, &repo_dir, b"shared.txt").expect("read conflict file");

            // Holding index.lock must fail cleanly before modifying the working tree.
            let before_lock =
                fs::read_to_string(repo_dir.join("shared.txt")).expect("read conflicted");
            let lock_path = repo_dir.join(".git/index.lock");
            fs::write(&lock_path, "locked").expect("write index.lock");
            let lock_err = resolve_conflict_file_inner(
                &runner,
                &repositories,
                &session.id,
                b"shared.txt".to_vec(),
                loaded.version.clone(),
                ConflictResolution::Text {
                    content: "resolved\n".to_owned(),
                },
                &events,
            )
            .await
            .expect_err("index.lock must fail");
            assert!(matches!(
                lock_err.failure_class,
                FailureClass::IndexLocked { .. }
            ));
            assert_eq!(
                fs::read_to_string(repo_dir.join("shared.txt")).expect("read after lock fail"),
                before_lock
            );
            fs::remove_file(&lock_path).expect("remove index.lock");

            // Now resolve cleanly and verify operation events.
            let result = resolve_conflict_file_inner(
                &runner,
                &repositories,
                &session.id,
                b"shared.txt".to_vec(),
                loaded.version,
                ConflictResolution::Text {
                    content: "resolved\n".to_owned(),
                },
                &events,
            )
            .await
            .expect("resolve succeeds");
            assert_eq!(result.path, "shared.txt");
            assert_eq!(result.remaining_conflict_count, 0);
            assert_eq!(
                fs::read_to_string(repo_dir.join("shared.txt")).expect("read resolved"),
                "resolved\n"
            );
            assert_eq!(
                sink.snapshot(),
                vec![
                    RecordedOpEvent::Started(session.id.clone(), "resolve shared.txt".to_owned()),
                    RecordedOpEvent::Finished(
                        session.id.clone(),
                        "resolve shared.txt".to_owned(),
                        false,
                    ),
                    RecordedOpEvent::Started(session.id.clone(), "resolve shared.txt".to_owned()),
                    RecordedOpEvent::Finished(
                        session.id.clone(),
                        "resolve shared.txt".to_owned(),
                        true,
                    ),
                ]
            );
        });
    }
}
