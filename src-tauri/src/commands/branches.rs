use std::sync::Arc;

use tauri::{AppHandle, State};

use crate::commands::BackendState;
use crate::git::branches::{
    self, BranchNameValidation, CreateBranchResult, DeleteLocalBranchResult,
    DeleteWorktreeAndBranchResult, LocalBranchDeletePlan, WorktreeDeleteOffer,
};
use crate::git::checkout::{self, CheckoutBranchResult, CheckoutTarget, StashAndSwitchResult};
use crate::git::error::CommandError;
use crate::git::remote_branches::{
    self, DeleteRemoteBranchResult, RemoteBranchDeleteExpectation, RemoteBranchDeletePlan,
};
use crate::git::runner::ProcessRunner;
use crate::repositories::events::{RepositoryEventSink, TauriEventSink};
use crate::repositories::registry::{RepositoryId, RepositoryRegistry};

pub(crate) async fn validate_new_branch_name_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    branch_name: String,
) -> Result<BranchNameValidation, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_read_operation(repository_id, move |repo_path| {
            branches::validate_new_local_branch_name(&runner, &repo_path, &branch_name)
        })
        .await
}

pub(crate) async fn create_branch_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    branch_name: String,
    commit_hash: String,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<CreateBranchResult, CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!("create branch {branch_name}");
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            branches::create_local_branch(&runner, &repo_path, &branch_name, &commit_hash)
        })
        .await
}

pub(crate) async fn inspect_local_branch_delete_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    branch_name: String,
) -> Result<LocalBranchDeletePlan, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_read_operation(repository_id, move |repo_path| {
            branches::inspect_local_branch_delete(&runner, &repo_path, &branch_name)
        })
        .await
}

pub(crate) async fn delete_local_branch_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    branch_name: String,
    expected_tip_hash: String,
    expected_unreachable_commit_count: u32,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<DeleteLocalBranchResult, CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!("delete branch {branch_name}");
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            branches::delete_local_branch(
                &runner,
                &repo_path,
                &branch_name,
                &expected_tip_hash,
                expected_unreachable_commit_count,
            )
        })
        .await
}

pub(crate) async fn delete_worktree_and_branch_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    branch_name: String,
    expected: WorktreeDeleteOffer,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<DeleteWorktreeAndBranchResult, CommandError> {
    let runner = Arc::clone(runner);
    let registry = Arc::clone(repositories);
    let operation = format!("delete worktree and branch {branch_name}");
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            branches::delete_worktree_and_branch(
                &runner,
                &repo_path,
                &branch_name,
                &expected,
                |path| registry.is_open_within(path),
            )
        })
        .await
}

pub(crate) async fn checkout_branch_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    target: CheckoutTarget,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<CheckoutBranchResult, CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!("checkout {}", target.display_label());
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            checkout::checkout_branch(&runner, &repo_path, &target)
        })
        .await
}

pub(crate) async fn stash_and_switch_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    target: CheckoutTarget,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<StashAndSwitchResult, CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!("stash and switch to {}", target.display_label());
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            checkout::stash_and_switch(&runner, &repo_path, &target)
        })
        .await
}

pub(crate) async fn inspect_remote_branch_delete_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    remote: String,
    branch: String,
) -> Result<RemoteBranchDeletePlan, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_read_operation(repository_id, move |repo_path| {
            remote_branches::inspect_remote_branch_delete(&runner, &repo_path, &remote, &branch)
        })
        .await
}

pub(crate) struct DeleteRemoteBranchArgs {
    pub(crate) remote: String,
    pub(crate) branch: String,
    pub(crate) expected_remote_branch: String,
    pub(crate) expected_tip_hash: String,
    pub(crate) expected_unreachable_commit_count: u32,
}

pub(crate) async fn delete_remote_branch_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    args: DeleteRemoteBranchArgs,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<DeleteRemoteBranchResult, CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!("delete remote branch {}/{}", args.remote, args.branch);
    let expected = RemoteBranchDeleteExpectation {
        remote_branch: args.expected_remote_branch,
        tip_hash: args.expected_tip_hash,
        unreachable_commit_count: args.expected_unreachable_commit_count,
    };
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            remote_branches::delete_remote_branch(
                &runner,
                &repo_path,
                &args.remote,
                &args.branch,
                &expected,
            )
        })
        .await
}

/// Validates a new local branch name against git ref rules and existing
/// branches without mutating the repository (AC-035).
#[tauri::command]
pub(crate) async fn validate_new_branch_name(
    repository_id: RepositoryId,
    branch_name: String,
    state: State<'_, BackendState>,
) -> Result<BranchNameValidation, CommandError> {
    let runner = state.runner().await?;
    validate_new_branch_name_inner(&runner, state.repositories(), &repository_id, branch_name).await
}

/// Creates a new local branch at `commit_hash` and switches to it via the
/// per-repository mutating-operation entry point (AC-034, AC-035, AC-071).
#[tauri::command]
pub(crate) async fn create_branch(
    repository_id: RepositoryId,
    branch_name: String,
    commit_hash: String,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<CreateBranchResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    create_branch_inner(
        &runner,
        state.repositories(),
        &repository_id,
        branch_name,
        commit_hash,
        &events,
    )
    .await
}

/// Inspects a local branch for deletion refusals and unreachable commit count
/// before confirmation (AC-036, AC-037).
#[tauri::command]
pub(crate) async fn inspect_local_branch_delete(
    repository_id: RepositoryId,
    branch_name: String,
    state: State<'_, BackendState>,
) -> Result<LocalBranchDeletePlan, CommandError> {
    let runner = state.runner().await?;
    inspect_local_branch_delete_inner(&runner, state.repositories(), &repository_id, branch_name)
        .await
}

/// Deletes a local branch after confirmation via the per-repository
/// mutating-operation entry point (AC-036, AC-037, AC-071).
#[tauri::command]
pub(crate) async fn delete_local_branch(
    repository_id: RepositoryId,
    branch_name: String,
    expected_tip_hash: String,
    expected_unreachable_commit_count: u32,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<DeleteLocalBranchResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    delete_local_branch_inner(
        &runner,
        state.repositories(),
        &repository_id,
        branch_name,
        expected_tip_hash,
        expected_unreachable_commit_count,
        &events,
    )
    .await
}

/// Deletes the worktree (through Paradev when it is a Paradev workspace) that
/// has a branch checked out, then the branch, while the inspection still offers
/// the `expected` deletion the user confirmed.
#[tauri::command]
pub(crate) async fn delete_worktree_and_branch(
    repository_id: RepositoryId,
    branch_name: String,
    expected: WorktreeDeleteOffer,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<DeleteWorktreeAndBranchResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    delete_worktree_and_branch_inner(
        &runner,
        state.repositories(),
        &repository_id,
        branch_name,
        expected,
        &events,
    )
    .await
}

/// Switches the working copy to a local or remote branch via the per-repository
/// mutating-operation entry point (AC-031, AC-032, AC-033, AC-071).
#[tauri::command]
pub(crate) async fn checkout_branch(
    repository_id: RepositoryId,
    target: CheckoutTarget,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<CheckoutBranchResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    checkout_branch_inner(
        &runner,
        state.repositories(),
        &repository_id,
        target,
        &events,
    )
    .await
}

/// Stashes uncommitted changes (including untracked files) and switches to the
/// target branch via the per-repository mutating-operation entry point
/// (AC-033, AC-096, AC-071).
#[tauri::command]
pub(crate) async fn stash_and_switch(
    repository_id: RepositoryId,
    target: CheckoutTarget,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<StashAndSwitchResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    stash_and_switch_inner(
        &runner,
        state.repositories(),
        &repository_id,
        target,
        &events,
    )
    .await
}

/// Inspects a remote branch for default-branch refusal and unreachable commit
/// count before confirmation (AC-104, AC-106).
#[tauri::command]
pub(crate) async fn inspect_remote_branch_delete(
    repository_id: RepositoryId,
    remote: String,
    branch: String,
    state: State<'_, BackendState>,
) -> Result<RemoteBranchDeletePlan, CommandError> {
    let runner = state.runner().await?;
    inspect_remote_branch_delete_inner(
        &runner,
        state.repositories(),
        &repository_id,
        remote,
        branch,
    )
    .await
}

/// Deletes a remote branch after confirmation via the per-repository
/// mutating-operation entry point (AC-105, AC-106, AC-071).
#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Tauri command arguments mirror the flat IPC invocation fields"
)]
pub(crate) async fn delete_remote_branch(
    repository_id: RepositoryId,
    remote: String,
    branch: String,
    expected_remote_branch: String,
    expected_tip_hash: String,
    expected_unreachable_commit_count: u32,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<DeleteRemoteBranchResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    delete_remote_branch_inner(
        &runner,
        state.repositories(),
        &repository_id,
        DeleteRemoteBranchArgs {
            remote,
            branch,
            expected_remote_branch,
            expected_tip_hash,
            expected_unreachable_commit_count,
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
    use std::path::{Path, PathBuf};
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
        let out = runner
            .run_git(dir, GitRunMode::Read, ["rev-parse", "HEAD"])
            .expect("rev-parse HEAD");
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    fn install_blocking_post_checkout_hook(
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
            .expect("pin core.hooksPath for fixture");
        let hook_path = hooks_dir.join("post-checkout");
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
                "post-checkout hook did not start within timeout"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn setup_blocking_repo(
        runner: &ProcessRunner,
        temp: &TempDir,
    ) -> (
        std::path::PathBuf,
        String,
        std::path::PathBuf,
        std::path::PathBuf,
    ) {
        let repo_dir = temp.path().join("repo");
        let head_commit = init_repo(runner, &repo_dir);
        runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                ["branch", "to-delete", &head_commit],
            )
            .expect("create helper branch");
        let started_marker = temp.path().join("hook-started");
        let release_marker = temp.path().join("hook-release");
        install_blocking_post_checkout_hook(runner, &repo_dir, &started_marker, &release_marker);
        (repo_dir, head_commit, started_marker, release_marker)
    }

    #[test]
    fn slow_post_checkout_hook_holds_operation_lock_and_serializes_mutations() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let repositories = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let (repo_dir, head_commit, started_marker, release_marker) =
                setup_blocking_repo(&runner, &temp);
            let session = repositories
                .open(&runner, repo_dir)
                .await
                .expect("open repo");
            let test_sink = Arc::new(TestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();

            let (cr, crep, csink, cid, ctip) = (
                Arc::clone(&runner),
                Arc::clone(&repositories),
                Arc::clone(&sink),
                session.id.clone(),
                head_commit.clone(),
            );
            let create_handle = tauri::async_runtime::spawn(async move {
                create_branch_inner(&cr, &crep, &cid, "feat/hooked".to_owned(), ctip, &csink).await
            });
            wait_for_marker(&started_marker);

            assert!(repositories.is_operation_locked(&session.id));
            assert_eq!(
                test_sink.snapshot(),
                vec![RecordedOpEvent::Started(
                    session.id.clone(),
                    "create branch feat/hooked".to_owned(),
                )]
            );

            // Queue a second mutation while the hook is still running; it must wait.
            let (dr, drep, dsink, did) = (
                Arc::clone(&runner),
                Arc::clone(&repositories),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let delete_handle = tauri::async_runtime::spawn(async move {
                delete_local_branch_inner(
                    &dr,
                    &drep,
                    &did,
                    "to-delete".to_owned(),
                    head_commit,
                    0,
                    &dsink,
                )
                .await
            });

            // Reads remain concurrent while the mutation lock is held (AC-016).
            let validation = validate_new_branch_name_inner(
                &runner,
                &repositories,
                &session.id,
                "feat/concurrent-read".to_owned(),
            )
            .await
            .expect("concurrent validation read succeeds");
            assert_eq!(
                validation,
                BranchNameValidation::Valid {
                    branch: "feat/concurrent-read".to_owned(),
                }
            );
            assert_eq!(
                test_sink.snapshot(),
                vec![RecordedOpEvent::Started(
                    session.id.clone(),
                    "create branch feat/hooked".to_owned(),
                )]
            );

            fs::write(&release_marker, b"go").expect("write release marker");
            let created = create_handle
                .await
                .expect("join create")
                .expect("create succeeds");
            assert!(matches!(created, CreateBranchResult::Created { .. }));
            let deleted = delete_handle
                .await
                .expect("join delete")
                .expect("delete succeeds");
            assert_eq!(
                deleted,
                DeleteLocalBranchResult::Deleted {
                    branch: "to-delete".to_owned(),
                    config_cleanup_error: None,
                }
            );
            assert!(!repositories.is_operation_locked(&session.id));
            assert_ordered_op_events(&test_sink.snapshot(), &session.id);
        });
    }

    fn assert_ordered_op_events(events: &[RecordedOpEvent], repo_id: &RepositoryId) {
        assert_eq!(
            events,
            [
                RecordedOpEvent::Started(repo_id.clone(), "create branch feat/hooked".to_owned()),
                RecordedOpEvent::Finished(
                    repo_id.clone(),
                    "create branch feat/hooked".to_owned(),
                    true,
                ),
                RecordedOpEvent::Started(repo_id.clone(), "delete branch to-delete".to_owned()),
                RecordedOpEvent::Finished(
                    repo_id.clone(),
                    "delete branch to-delete".to_owned(),
                    true,
                ),
            ]
        );
    }

    fn assert_ordered_checkout_op_events(events: &[RecordedOpEvent], repo_id: &RepositoryId) {
        assert_eq!(
            events,
            [
                RecordedOpEvent::Started(repo_id.clone(), "checkout to-delete".to_owned()),
                RecordedOpEvent::Finished(repo_id.clone(), "checkout to-delete".to_owned(), true),
                RecordedOpEvent::Started(repo_id.clone(), "delete branch main".to_owned()),
                RecordedOpEvent::Finished(repo_id.clone(), "delete branch main".to_owned(), true),
            ]
        );
    }

    #[test]
    fn slow_post_checkout_hook_on_checkout_holds_operation_lock_and_serializes_mutations() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let repositories = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let (repo_dir, head_commit, started_marker, release_marker) =
                setup_blocking_repo(&runner, &temp);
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
            let checkout_handle = tauri::async_runtime::spawn(async move {
                checkout_branch_inner(
                    &cr,
                    &crep,
                    &cid,
                    CheckoutTarget::Local {
                        branch: "to-delete".to_owned(),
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
                    "checkout to-delete".to_owned(),
                )]
            );

            let (dr, drep, dsink, did) = (
                Arc::clone(&runner),
                Arc::clone(&repositories),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let delete_handle = tauri::async_runtime::spawn(async move {
                delete_local_branch_inner(
                    &dr,
                    &drep,
                    &did,
                    "main".to_owned(),
                    head_commit,
                    0,
                    &dsink,
                )
                .await
            });

            let validation = validate_new_branch_name_inner(
                &runner,
                &repositories,
                &session.id,
                "feat/concurrent-checkout-read".to_owned(),
            )
            .await
            .expect("concurrent read succeeds");
            assert_eq!(
                validation,
                BranchNameValidation::Valid {
                    branch: "feat/concurrent-checkout-read".to_owned(),
                }
            );

            fs::write(&release_marker, b"go").expect("write release marker");
            let switched = checkout_handle
                .await
                .expect("join checkout")
                .expect("checkout succeeds");
            assert_eq!(switched.branch, "to-delete");

            let deleted = delete_handle
                .await
                .expect("join delete")
                .expect("delete succeeds");
            assert_eq!(
                deleted,
                DeleteLocalBranchResult::Deleted {
                    branch: "main".to_owned(),
                    config_cleanup_error: None,
                }
            );
            assert!(!repositories.is_operation_locked(&session.id));
            assert_ordered_checkout_op_events(&test_sink.snapshot(), &session.id);
        });
    }

    fn setup_blocking_repo_with_remote(
        runner: &ProcessRunner,
        temp: &TempDir,
    ) -> (PathBuf, String, PathBuf, PathBuf) {
        let bare_dir = temp.path().join("remote.git");
        fs::create_dir_all(&bare_dir).expect("create bare dir");
        runner
            .run_git(
                &bare_dir,
                GitRunMode::Mutation,
                ["init", "--bare", "-b", "main"],
            )
            .expect("bare init");

        let (repo_dir, head_commit, started_marker, release_marker) =
            setup_blocking_repo(runner, temp);
        let bare_arg = bare_dir.to_string_lossy().into_owned();
        runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                ["remote", "add", "origin", &bare_arg],
            )
            .expect("add remote");
        runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                ["push", "-u", "origin", "main"],
            )
            .expect("push main");
        runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                ["push", "origin", "to-delete"],
            )
            .expect("push to-delete");
        (repo_dir, head_commit, started_marker, release_marker)
    }

    fn assert_ordered_remote_delete_op_events(events: &[RecordedOpEvent], repo_id: &RepositoryId) {
        assert_eq!(
            events,
            [
                RecordedOpEvent::Started(repo_id.clone(), "create branch feat/hooked".to_owned()),
                RecordedOpEvent::Finished(
                    repo_id.clone(),
                    "create branch feat/hooked".to_owned(),
                    true,
                ),
                RecordedOpEvent::Started(
                    repo_id.clone(),
                    "delete remote branch origin/to-delete".to_owned(),
                ),
                RecordedOpEvent::Finished(
                    repo_id.clone(),
                    "delete remote branch origin/to-delete".to_owned(),
                    true,
                ),
            ]
        );
    }

    #[test]
    fn slow_post_checkout_hook_serializes_delete_remote_branch_under_operation_lock() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let repositories = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let (repo_dir, head_commit, started_marker, release_marker) =
                setup_blocking_repo_with_remote(&runner, &temp);

            let session = repositories
                .open(&runner, repo_dir)
                .await
                .expect("open repo");
            let test_sink = Arc::new(TestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();

            let (cr, crep, csink, cid, ctip) = (
                Arc::clone(&runner),
                Arc::clone(&repositories),
                Arc::clone(&sink),
                session.id.clone(),
                head_commit.clone(),
            );
            let create_handle = tauri::async_runtime::spawn(async move {
                create_branch_inner(&cr, &crep, &cid, "feat/hooked".to_owned(), ctip, &csink).await
            });
            wait_for_marker(&started_marker);

            assert!(repositories.is_operation_locked(&session.id));

            let (dr, drep, dsink, did) = (
                Arc::clone(&runner),
                Arc::clone(&repositories),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let delete_handle = tauri::async_runtime::spawn(async move {
                delete_remote_branch_inner(
                    &dr,
                    &drep,
                    &did,
                    DeleteRemoteBranchArgs {
                        remote: "origin".to_owned(),
                        branch: "to-delete".to_owned(),
                        expected_remote_branch: "to-delete".to_owned(),
                        expected_tip_hash: head_commit,
                        expected_unreachable_commit_count: 0,
                    },
                    &dsink,
                )
                .await
            });

            // Concurrent read inspection stays unblocked while the mutation lock is held.
            let plan = inspect_remote_branch_delete_inner(
                &runner,
                &repositories,
                &session.id,
                "origin".to_owned(),
                "to-delete".to_owned(),
            )
            .await
            .expect("concurrent remote inspect succeeds");
            assert!(matches!(plan, RemoteBranchDeletePlan::Confirm { .. }));

            fs::write(&release_marker, b"go").expect("write release marker");
            let created = create_handle
                .await
                .expect("join create")
                .expect("create succeeds");
            assert!(matches!(created, CreateBranchResult::Created { .. }));
            let deleted = delete_handle
                .await
                .expect("join remote delete")
                .expect("remote delete succeeds");
            assert_eq!(
                deleted,
                DeleteRemoteBranchResult::Deleted {
                    remote: "origin".to_owned(),
                    branch: "to-delete".to_owned(),
                }
            );
            assert!(!repositories.is_operation_locked(&session.id));
            assert_ordered_remote_delete_op_events(&test_sink.snapshot(), &session.id);
        });
    }
}
