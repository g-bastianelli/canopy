use std::sync::Arc;

use tauri::{AppHandle, State};

use crate::commands::BackendState;
use crate::git::error::CommandError;
use crate::git::runner::ProcessRunner;
use crate::git::stash_apply;
use crate::git::stashes::{self, ApplyStashResult, CreateStashResult, DropStashResult};
use crate::repositories::events::{RepositoryEventSink, TauriEventSink};
use crate::repositories::registry::{RepositoryId, RepositoryRegistry};

pub(crate) async fn create_stash_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    message: Option<String>,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<CreateStashResult, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_mutating_operation(
            repository_id,
            "stash changes".to_owned(),
            events,
            move |repo_path| stashes::create_stash(&runner, &repo_path, message.as_deref()),
        )
        .await
}

pub(crate) async fn apply_stash_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    stash_hash: String,
    stash_selector: Option<String>,
    stash_message: Option<String>,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<ApplyStashResult, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_mutating_operation(
            repository_id,
            "apply stash".to_owned(),
            events,
            move |repo_path| {
                stashes::apply_stash(
                    &runner,
                    &repo_path,
                    &stash_hash,
                    stash_selector.as_deref(),
                    stash_message.as_deref(),
                )
            },
        )
        .await
}

pub(crate) async fn pop_stash_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    stash_hash: String,
    stash_selector: Option<String>,
    stash_message: Option<String>,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<ApplyStashResult, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_mutating_operation(
            repository_id,
            "pop stash".to_owned(),
            events,
            move |repo_path| {
                stashes::pop_stash(
                    &runner,
                    &repo_path,
                    &stash_hash,
                    stash_selector.as_deref(),
                    stash_message.as_deref(),
                )
            },
        )
        .await
}

pub(crate) async fn drop_stash_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    stash_hash: String,
    stash_selector: Option<String>,
    stash_message: Option<String>,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<DropStashResult, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_mutating_operation(
            repository_id,
            "drop stash".to_owned(),
            events,
            move |repo_path| {
                stashes::drop_stash(
                    &runner,
                    &repo_path,
                    &stash_hash,
                    stash_selector.as_deref(),
                    stash_message.as_deref(),
                )
            },
        )
        .await
}

pub(crate) async fn abort_stash_apply_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    stash_hash: String,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<(), CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_mutating_operation(
            repository_id,
            "abort stash apply".to_owned(),
            events,
            move |repo_path| stash_apply::abort_stash_apply(&runner, &repo_path, &stash_hash),
        )
        .await
}

/// Stashes all uncommitted changes including untracked files via the
/// per-repository mutating-operation entry point (AC-027, AC-071).
#[tauri::command]
pub(crate) async fn create_stash(
    repository_id: RepositoryId,
    message: Option<String>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<CreateStashResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    create_stash_inner(
        &runner,
        state.repositories(),
        &repository_id,
        message,
        &events,
    )
    .await
}

/// Applies a stash designated by hash onto a clean working copy via the
/// per-repository mutating-operation entry point (AC-028, AC-081, AC-071).
#[tauri::command]
pub(crate) async fn apply_stash(
    repository_id: RepositoryId,
    stash_hash: String,
    stash_selector: Option<String>,
    stash_message: Option<String>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<ApplyStashResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    apply_stash_inner(
        &runner,
        state.repositories(),
        &repository_id,
        stash_hash,
        stash_selector,
        stash_message,
        &events,
    )
    .await
}

/// Pops a stash designated by hash onto a clean working copy via the
/// per-repository mutating-operation entry point (AC-028, AC-081, AC-071).
#[tauri::command]
pub(crate) async fn pop_stash(
    repository_id: RepositoryId,
    stash_hash: String,
    stash_selector: Option<String>,
    stash_message: Option<String>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<ApplyStashResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    pop_stash_inner(
        &runner,
        state.repositories(),
        &repository_id,
        stash_hash,
        stash_selector,
        stash_message,
        &events,
    )
    .await
}

/// Drops a stash designated by hash after confirmation via the per-repository
/// mutating-operation entry point (AC-030, AC-071).
#[tauri::command]
pub(crate) async fn drop_stash(
    repository_id: RepositoryId,
    stash_hash: String,
    stash_selector: Option<String>,
    stash_message: Option<String>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<DropStashResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    drop_stash_inner(
        &runner,
        state.repositories(),
        &repository_id,
        stash_hash,
        stash_selector,
        stash_message,
        &events,
    )
    .await
}

/// Aborts the conflicted stash apply held by Canopy after confirmation via the
/// per-repository mutating-operation entry point (AC-082, AC-071, D21).
#[tauri::command]
pub(crate) async fn abort_stash_apply(
    repository_id: RepositoryId,
    stash_hash: String,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<(), CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    abort_stash_apply_inner(
        &runner,
        state.repositories(),
        &repository_id,
        stash_hash,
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

    fn init_repo(runner: &ProcessRunner, dir: &Path) {
        fs::create_dir_all(dir).expect("create repo dir");
        runner
            .run_git(dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        fs::write(dir.join("file.txt"), "initial\n").expect("write file");
        runner
            .run_git(dir, GitRunMode::Mutation, ["add", "file.txt"])
            .expect("git add");
        runner
            .run_git(
                dir,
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
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "user.name", "Canopy Test"],
            )
            .expect("config name");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "user.email", "test@example.com"],
            )
            .expect("config email");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "commit.gpgsign", "false"],
            )
            .expect("config gpgsign");
    }

    #[test]
    fn stash_commands_emit_operation_events_and_run_end_to_end() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let repositories = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            init_repo(&runner, &repo_dir);

            let session = repositories
                .open(&runner, repo_dir.clone())
                .await
                .expect("open repo");
            let test_sink = Arc::new(TestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();

            fs::write(repo_dir.join("file.txt"), "modified\n").expect("modify");
            fs::write(repo_dir.join("untracked.txt"), "untracked\n").expect("untracked");

            let created = create_stash_inner(
                &runner,
                &repositories,
                &session.id,
                Some("cmd stash".to_owned()),
                &sink,
            )
            .await
            .expect("create stash");
            let stash = match created {
                CreateStashResult::Created { stash } => Some(stash),
                CreateStashResult::NothingToStash => None,
            }
            .expect("expected created stash");

            let applied = apply_stash_inner(
                &runner,
                &repositories,
                &session.id,
                stash.hash.clone(),
                stash.selector.clone(),
                Some(stash.message.clone()),
                &sink,
            )
            .await
            .expect("apply stash");
            assert_eq!(
                applied,
                ApplyStashResult::Applied {
                    hash: stash.hash.clone(),
                    dropped: false,
                }
            );

            // Second apply while dirty is refused without failing the operation channel.
            let refused = pop_stash_inner(
                &runner,
                &repositories,
                &session.id,
                stash.hash.clone(),
                stash.selector.clone(),
                Some(stash.message.clone()),
                &sink,
            )
            .await
            .expect("pop dirty returns refusal");
            assert!(matches!(
                refused,
                ApplyStashResult::RefusedDirtyWorkingCopy { .. }
            ));

            let dropped = drop_stash_inner(
                &runner,
                &repositories,
                &session.id,
                stash.hash.clone(),
                stash.selector.clone(),
                Some(stash.message.clone()),
                &sink,
            )
            .await
            .expect("drop stash");
            assert!(matches!(dropped, DropStashResult::Dropped { .. }));

            assert_eq!(
                test_sink.snapshot(),
                vec![
                    RecordedOpEvent::Started(session.id.clone(), "stash changes".to_owned()),
                    RecordedOpEvent::Finished(session.id.clone(), "stash changes".to_owned(), true),
                    RecordedOpEvent::Started(session.id.clone(), "apply stash".to_owned()),
                    RecordedOpEvent::Finished(session.id.clone(), "apply stash".to_owned(), true),
                    RecordedOpEvent::Started(session.id.clone(), "pop stash".to_owned()),
                    RecordedOpEvent::Finished(session.id.clone(), "pop stash".to_owned(), true),
                    RecordedOpEvent::Started(session.id.clone(), "drop stash".to_owned()),
                    RecordedOpEvent::Finished(session.id.clone(), "drop stash".to_owned(), true),
                ]
            );
        });
    }

    #[test]
    fn abort_stash_apply_command_emits_operation_events_and_restores_files() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let repositories = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            init_repo(&runner, &repo_dir);

            let session = repositories
                .open(&runner, repo_dir.clone())
                .await
                .expect("open repo");
            let test_sink = Arc::new(TestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();

            fs::write(repo_dir.join("file.txt"), "stash version\n").expect("modify");
            let created = create_stash_inner(
                &runner,
                &repositories,
                &session.id,
                Some("conflict stash".to_owned()),
                &sink,
            )
            .await
            .expect("create stash");
            let stash = match created {
                CreateStashResult::Created { stash } => Some(stash),
                CreateStashResult::NothingToStash => None,
            }
            .expect("expected created stash");

            fs::write(repo_dir.join("file.txt"), "main version\n").expect("diverge");
            runner
                .run_git(
                    &repo_dir,
                    GitRunMode::Mutation,
                    ["commit", "-am", "diverge"],
                )
                .expect("commit diverge");

            let applied = apply_stash_inner(
                &runner,
                &repositories,
                &session.id,
                stash.hash.clone(),
                stash.selector.clone(),
                Some(stash.message.clone()),
                &sink,
            )
            .await
            .expect("conflicted apply");
            assert!(matches!(applied, ApplyStashResult::Conflicted { .. }));

            abort_stash_apply_inner(
                &runner,
                &repositories,
                &session.id,
                stash.hash.clone(),
                &sink,
            )
            .await
            .expect("abort stash apply");

            assert_eq!(
                fs::read_to_string(repo_dir.join("file.txt")).expect("read file"),
                "main version\n"
            );
            let recorded = test_sink.snapshot();
            assert!(recorded.contains(&RecordedOpEvent::Started(
                session.id.clone(),
                "abort stash apply".to_owned(),
            )));
            assert!(recorded.contains(&RecordedOpEvent::Finished(
                session.id.clone(),
                "abort stash apply".to_owned(),
                true,
            )));
        });
    }
}
