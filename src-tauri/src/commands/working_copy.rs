use std::sync::Arc;

use tauri::{AppHandle, State};

use crate::commands::BackendState;
use crate::git::discard::{self, DiscardTarget, DiscardUnstagedResult};
use crate::git::error::CommandError;
use crate::git::patch::DiffLineRef;
use crate::git::runner::ProcessRunner;
use crate::git::staging::{self, WorkingCopyFileDiff};
use crate::git::status::{WorkingCopySide, WorkingCopyStatus, read_working_copy_status};
use crate::repositories::events::{RepositoryEventSink, TauriEventSink};
use crate::repositories::registry::{RepositoryId, RepositoryRegistry};

fn format_discard_operation_name(target_count: usize) -> String {
    if target_count == 1 {
        "discard 1 file".to_owned()
    } else {
        format!("discard {target_count} files")
    }
}

pub(crate) async fn discard_unstaged_changes_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    targets: Vec<DiscardTarget>,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<DiscardUnstagedResult, CommandError> {
    let runner = Arc::clone(runner);
    let operation = format_discard_operation_name(targets.len());
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            discard::discard_unstaged_changes(&runner, &repo_path, &targets)
        })
        .await
}

pub(crate) async fn get_working_copy_file_diff_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    side: WorkingCopySide,
    path_bytes: Vec<u8>,
    old_path_bytes: Option<Vec<u8>>,
) -> Result<WorkingCopyFileDiff, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_read_operation(repository_id, move |repo_path| {
            staging::read_working_copy_file_diff(
                &runner,
                &repo_path,
                side,
                &path_bytes,
                old_path_bytes.as_deref(),
            )
        })
        .await
}

pub(crate) async fn stage_file_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    path_bytes: Vec<u8>,
    old_path_bytes: Option<Vec<u8>>,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<(), CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!("stage {}", String::from_utf8_lossy(&path_bytes));
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            staging::stage_file(&runner, &repo_path, &path_bytes, old_path_bytes.as_deref())
        })
        .await
}

pub(crate) async fn unstage_file_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    path_bytes: Vec<u8>,
    old_path_bytes: Option<Vec<u8>>,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<(), CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!("unstage {}", String::from_utf8_lossy(&path_bytes));
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            staging::unstage_file(&runner, &repo_path, &path_bytes, old_path_bytes.as_deref())
        })
        .await
}

pub(crate) async fn stage_lines_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    path_bytes: Vec<u8>,
    selected_lines: Vec<DiffLineRef>,
    expected_fingerprint: String,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<(), CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!("stage lines in {}", String::from_utf8_lossy(&path_bytes));
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            staging::stage_lines(
                &runner,
                &repo_path,
                &path_bytes,
                &selected_lines,
                &expected_fingerprint,
            )
        })
        .await
}

pub(crate) struct UnstageLinesRequest {
    pub(crate) path_bytes: Vec<u8>,
    pub(crate) old_path_bytes: Option<Vec<u8>>,
    pub(crate) selected_lines: Vec<DiffLineRef>,
    pub(crate) expected_fingerprint: String,
}

pub(crate) async fn unstage_lines_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    request: UnstageLinesRequest,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<(), CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!(
        "unstage lines in {}",
        String::from_utf8_lossy(&request.path_bytes)
    );
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            staging::unstage_lines(
                &runner,
                &repo_path,
                &request.path_bytes,
                request.old_path_bytes.as_deref(),
                &request.selected_lines,
                &request.expected_fingerprint,
            )
        })
        .await
}

/// Returns staged/unstaged working-copy entries, unique changed file count, and
/// any active merge/rebase/cherry-pick operation for an open repository session.
#[tauri::command]
pub(crate) async fn get_working_copy_status(
    repository_id: RepositoryId,
    state: State<'_, BackendState>,
) -> Result<WorkingCopyStatus, CommandError> {
    let runner = state.runner().await?;
    state
        .repositories()
        .run_read_operation(&repository_id, move |repo_path| {
            read_working_copy_status(&runner, &repo_path)
        })
        .await
}

/// Discards unstaged working-tree changes for the requested targets via the
/// per-repository mutating-operation entry point (AC-071, AC-102, AC-103).
#[tauri::command]
pub(crate) async fn discard_unstaged_changes(
    repository_id: RepositoryId,
    targets: Vec<DiscardTarget>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<DiscardUnstagedResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    discard_unstaged_changes_inner(
        &runner,
        state.repositories(),
        &repository_id,
        targets,
        &events,
    )
    .await
}

/// Returns the structured unified diff for a staged, unstaged, or untracked
/// working-copy entry (AC-020, AC-021, AC-022).
#[tauri::command]
pub(crate) async fn get_working_copy_file_diff(
    repository_id: RepositoryId,
    side: WorkingCopySide,
    path_bytes: Vec<u8>,
    old_path_bytes: Option<Vec<u8>>,
    state: State<'_, BackendState>,
) -> Result<WorkingCopyFileDiff, CommandError> {
    let runner = state.runner().await?;
    get_working_copy_file_diff_inner(
        &runner,
        state.repositories(),
        &repository_id,
        side,
        path_bytes,
        old_path_bytes,
    )
    .await
}

/// Stages an entire working-copy file through the per-repository mutating
/// operation entry point (AC-019, AC-071).
#[tauri::command]
pub(crate) async fn stage_file(
    repository_id: RepositoryId,
    path_bytes: Vec<u8>,
    old_path_bytes: Option<Vec<u8>>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<(), CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    stage_file_inner(
        &runner,
        state.repositories(),
        &repository_id,
        path_bytes,
        old_path_bytes,
        &events,
    )
    .await
}

/// Unstages an entire staged file through the per-repository mutating
/// operation entry point (AC-019, AC-071).
#[tauri::command]
pub(crate) async fn unstage_file(
    repository_id: RepositoryId,
    path_bytes: Vec<u8>,
    old_path_bytes: Option<Vec<u8>>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<(), CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    unstage_file_inner(
        &runner,
        state.repositories(),
        &repository_id,
        path_bytes,
        old_path_bytes,
        &events,
    )
    .await
}

/// Stages selected changed lines of an unstaged text file through the
/// per-repository mutating operation entry point (AC-020, AC-071).
#[tauri::command]
pub(crate) async fn stage_lines(
    repository_id: RepositoryId,
    path_bytes: Vec<u8>,
    selected_lines: Vec<DiffLineRef>,
    expected_fingerprint: String,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<(), CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    stage_lines_inner(
        &runner,
        state.repositories(),
        &repository_id,
        path_bytes,
        selected_lines,
        expected_fingerprint,
        &events,
    )
    .await
}

/// Unstages selected changed lines of a staged text file through the
/// per-repository mutating operation entry point (AC-021, AC-071).
#[tauri::command]
pub(crate) async fn unstage_lines(
    repository_id: RepositoryId,
    path_bytes: Vec<u8>,
    old_path_bytes: Option<Vec<u8>>,
    selected_lines: Vec<DiffLineRef>,
    expected_fingerprint: String,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<(), CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    unstage_lines_inner(
        &runner,
        state.repositories(),
        &repository_id,
        UnstageLinesRequest {
            path_bytes,
            old_path_bytes,
            selected_lines,
            expected_fingerprint,
        },
        &events,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::discard::DiscardEntryKind;
    use crate::git::error::FailureClass;
    use crate::git::runner::{GitRunMode, ProcessRunner};
    use crate::git::status::{RepositoryOperation, WorkingCopyChangeType, WorkingCopySide};
    use crate::repositories::events::{
        OperationFinishedEvent, OperationStartedEvent, RepositoryChangedEvent,
    };
    use crate::repositories::registry::RepositoryRegistry;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::fs;
    use std::sync::{Arc, Mutex, PoisonError};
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

    #[test]
    fn working_copy_status_reads_open_session_and_rejects_closed_session() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let registry = RepositoryRegistry::new();
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("create repo dir");
            runner
                .run_git(&repo_dir, GitRunMode::Mutation, ["init", "-b", "main"])
                .expect("git init");
            fs::write(repo_dir.join("note.txt"), "hello\n").expect("write note");

            let session = registry
                .open(&runner, repo_dir)
                .await
                .expect("open session");

            let runner_read = Arc::clone(&runner);
            let status = registry
                .run_read_operation(&session.id, move |repo_path| {
                    read_working_copy_status(&runner_read, &repo_path)
                })
                .await
                .expect("read working copy status");

            assert_eq!(status.operation, RepositoryOperation::None);
            assert_eq!(status.changed_file_count, 1);
            assert_eq!(status.entries.len(), 1);
            assert_eq!(status.entries[0].path, "note.txt");
            assert_eq!(status.entries[0].side, WorkingCopySide::Unstaged);
            assert_eq!(
                status.entries[0].change_type,
                WorkingCopyChangeType::Untracked
            );

            registry.close(&session.id).expect("close session");

            let runner_closed = Arc::clone(&runner);
            let err = registry
                .run_read_operation(&session.id, move |repo_path| {
                    read_working_copy_status(&runner_closed, &repo_path)
                })
                .await
                .expect_err("closed session must fail");
            assert!(err.message.contains("is not open"));
        });
    }

    #[test]
    fn discard_unstaged_changes_runs_through_operation_lock_and_emits_lifecycle_events() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let repositories = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("create repo dir");
            runner
                .run_git(&repo_dir, GitRunMode::Mutation, ["init", "-b", "main"])
                .expect("git init");
            fs::write(repo_dir.join("tracked.txt"), "base\n").expect("write base");
            runner
                .run_git(&repo_dir, GitRunMode::Mutation, ["add", "tracked.txt"])
                .expect("git add");
            runner
                .run_git(
                    &repo_dir,
                    GitRunMode::Mutation,
                    [
                        "-c",
                        "user.name=Canopy Test",
                        "-c",
                        "user.email=test@example.com",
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

            fs::write(repo_dir.join("tracked.txt"), "dirty\n").expect("modify tracked");
            fs::write(repo_dir.join("temp.txt"), "untracked\n").expect("write temp");

            let session = repositories
                .open(&runner, repo_dir.clone())
                .await
                .expect("open session");
            let sink = Arc::new(TestEventSink::default());
            let events: Arc<dyn RepositoryEventSink> = sink.clone();

            let result = discard_unstaged_changes_inner(
                &runner,
                &repositories,
                &session.id,
                vec![
                    DiscardTarget {
                        path_bytes: b"tracked.txt".to_vec(),
                        kind: DiscardEntryKind::Tracked,
                    },
                    DiscardTarget {
                        path_bytes: b"temp.txt".to_vec(),
                        kind: DiscardEntryKind::Untracked,
                    },
                ],
                &events,
            )
            .await
            .expect("discard succeeds");

            assert_eq!(
                result,
                DiscardUnstagedResult {
                    restored_tracked_count: 1,
                    deleted_untracked_count: 1,
                    skipped_conflicted_count: 0,
                }
            );
            assert_eq!(
                fs::read_to_string(repo_dir.join("tracked.txt")).expect("read tracked"),
                "base\n"
            );
            assert!(!repo_dir.join("temp.txt").exists());
            assert_eq!(
                sink.snapshot(),
                vec![
                    RecordedOpEvent::Started(session.id.clone(), "discard 2 files".to_owned()),
                    RecordedOpEvent::Finished(
                        session.id.clone(),
                        "discard 2 files".to_owned(),
                        true,
                    ),
                ]
            );

            repositories.close(&session.id).expect("close session");
            let err = discard_unstaged_changes_inner(
                &runner,
                &repositories,
                &session.id,
                vec![DiscardTarget {
                    path_bytes: b"tracked.txt".to_vec(),
                    kind: DiscardEntryKind::Tracked,
                }],
                &events,
            )
            .await
            .expect_err("closed session must fail");
            assert!(err.message.contains("is not open"));
        });
    }

    fn init_repo_with_app_file(runner: &ProcessRunner, repo_dir: &std::path::Path) {
        fs::create_dir_all(repo_dir).expect("create repo dir");
        runner
            .run_git(repo_dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["config", "user.name", "Test"],
            )
            .expect("config user.name");
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["config", "user.email", "test@example.com"],
            )
            .expect("config user.email");
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["config", "core.hooksPath", "/dev/null"],
            )
            .expect("config hooksPath");
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["config", "commit.gpgsign", "false"],
            )
            .expect("config gpgsign");

        fs::write(repo_dir.join("app.txt"), "one\ntwo\n").expect("write app");
        runner
            .run_git(repo_dir, GitRunMode::Mutation, ["add", "app.txt"])
            .expect("git add");
        runner
            .run_git(repo_dir, GitRunMode::Mutation, ["commit", "-m", "init"])
            .expect("git commit");
        fs::write(repo_dir.join("app.txt"), "one\ntwo-edited\n").expect("edit app");
    }

    #[test]
    fn staging_commands_emit_operation_events_and_report_index_lock() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let registry = Arc::new(RepositoryRegistry::new());
            let sink = Arc::new(TestEventSink::default());
            let events: Arc<dyn RepositoryEventSink> = sink.clone();
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            init_repo_with_app_file(&runner, &repo_dir);

            let session = registry
                .open(&runner, repo_dir.clone())
                .await
                .expect("open session");

            let diff = get_working_copy_file_diff_inner(
                &runner,
                &registry,
                &session.id,
                WorkingCopySide::Unstaged,
                b"app.txt".to_vec(),
                None,
            )
            .await
            .expect("get diff");
            assert!(diff.can_stage_lines);

            stage_lines_inner(
                &runner,
                &registry,
                &session.id,
                b"app.txt".to_vec(),
                vec![DiffLineRef {
                    hunk_index: 0,
                    line_index: 1,
                }],
                diff.diff_fingerprint.clone(),
                &events,
            )
            .await
            .expect("stage lines");

            let staged_diff = get_working_copy_file_diff_inner(
                &runner,
                &registry,
                &session.id,
                WorkingCopySide::Staged,
                b"app.txt".to_vec(),
                None,
            )
            .await
            .expect("get staged diff");
            unstage_lines_inner(
                &runner,
                &registry,
                &session.id,
                UnstageLinesRequest {
                    path_bytes: b"app.txt".to_vec(),
                    old_path_bytes: None,
                    selected_lines: vec![DiffLineRef {
                        hunk_index: 0,
                        line_index: 1,
                    }],
                    expected_fingerprint: staged_diff.diff_fingerprint,
                },
                &events,
            )
            .await
            .expect("unstage lines");

            stage_file_inner(
                &runner,
                &registry,
                &session.id,
                b"app.txt".to_vec(),
                None,
                &events,
            )
            .await
            .expect("stage file");

            unstage_file_inner(
                &runner,
                &registry,
                &session.id,
                b"app.txt".to_vec(),
                None,
                &events,
            )
            .await
            .expect("unstage file");

            let recorded = sink.snapshot();
            assert_eq!(recorded.len(), 8);
            assert!(matches!(
                &recorded[0],
                RecordedOpEvent::Started(id, op) if id == &session.id && op == "stage lines in app.txt"
            ));
            assert!(matches!(
                &recorded[1],
                RecordedOpEvent::Finished(id, op, true) if id == &session.id && op == "stage lines in app.txt"
            ));
        });
    }

    #[test]
    fn staging_commands_report_index_lock_without_deleting_lock_file() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let registry = Arc::new(RepositoryRegistry::new());
            let sink = Arc::new(TestEventSink::default());
            let events: Arc<dyn RepositoryEventSink> = sink.clone();
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            init_repo_with_app_file(&runner, &repo_dir);

            let session = registry
                .open(&runner, repo_dir.clone())
                .await
                .expect("open session");

            let lock_path = repo_dir.join(".git").join("index.lock");
            fs::write(&lock_path, "locked\n").expect("write index.lock");
            let locked_err = stage_file_inner(
                &runner,
                &registry,
                &session.id,
                b"app.txt".to_vec(),
                None,
                &events,
            )
            .await
            .expect_err("locked stage must fail");
            assert!(matches!(
                locked_err.failure_class,
                FailureClass::IndexLocked { .. }
            ));
            assert!(lock_path.exists());

            let recorded = sink.snapshot();
            assert_eq!(recorded.len(), 2);
            assert!(matches!(
                &recorded[1],
                RecordedOpEvent::Finished(id, op, false) if id == &session.id && op == "stage app.txt"
            ));
        });
    }
}
