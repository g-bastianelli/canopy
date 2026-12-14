use std::sync::Arc;

use tauri::{AppHandle, State};

use crate::commands::BackendState;
use crate::git::error::CommandError;
use crate::git::history_changes::{
    self, CherryPickArgs, InspectRebaseArgs, MergeBranchArgs, RebaseBranchArgs, RebasePlan,
};
use crate::git::interactive_rebase::{
    self, InspectInteractiveRebaseArgs, InteractiveRebaseEntry, InteractiveRebasePlan,
    StartInteractiveRebaseArgs,
};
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

pub(crate) struct MergeRequest {
    pub(crate) branch_ref: String,
    pub(crate) expected_oid: String,
    pub(crate) expected_head_ref: String,
    pub(crate) expected_head_oid: String,
}

pub(crate) struct RebaseRequest {
    pub(crate) onto_ref: String,
    pub(crate) expected_branch_ref: String,
    pub(crate) expected_head_oid: String,
    pub(crate) expected_onto_oid: String,
    pub(crate) expected_upstream_commit_count: u32,
}

pub(crate) struct CherryPickRequest {
    pub(crate) commit: String,
    pub(crate) expected_head_ref: Option<String>,
    pub(crate) expected_head_oid: String,
}

pub(crate) struct StartInteractiveRebaseRequest {
    pub(crate) base_oid: String,
    pub(crate) expected_branch_ref: String,
    pub(crate) expected_head_oid: String,
    pub(crate) expected_upstream_commit_count: u32,
    pub(crate) entries: Vec<InteractiveRebaseEntry>,
}

pub(crate) async fn merge_branch_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    request: MergeRequest,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<OperationActionResult, CommandError> {
    let runner = Arc::clone(runner);
    let operation = format!("merge {}", short_ref_name(&request.branch_ref));
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            history_changes::merge_branch(
                &runner,
                &repo_path,
                &MergeBranchArgs {
                    branch_ref: &request.branch_ref,
                    expected_oid: &request.expected_oid,
                    expected_head_ref: &request.expected_head_ref,
                    expected_head_oid: &request.expected_head_oid,
                },
            )
        })
        .await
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
                &RebaseBranchArgs {
                    onto_ref: &request.onto_ref,
                    expected_branch_ref: &request.expected_branch_ref,
                    expected_head_oid: &request.expected_head_oid,
                    expected_onto_oid: &request.expected_onto_oid,
                    expected_upstream_commit_count: request.expected_upstream_commit_count,
                },
            )
        })
        .await
}

pub(crate) async fn cherry_pick_commit_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    request: CherryPickRequest,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<OperationActionResult, CommandError> {
    let runner = Arc::clone(runner);
    let short = request.commit.get(..7).unwrap_or(&request.commit);
    let operation = format!("cherry-pick {short}");
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            history_changes::cherry_pick_commit(
                &runner,
                &repo_path,
                &CherryPickArgs {
                    commit: &request.commit,
                    expected_head_ref: request.expected_head_ref.as_deref(),
                    expected_head_oid: &request.expected_head_oid,
                },
            )
        })
        .await
}

pub(crate) async fn start_interactive_rebase_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    request: StartInteractiveRebaseRequest,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<OperationActionResult, CommandError> {
    let runner = Arc::clone(runner);
    let branch = short_ref_name(&request.expected_branch_ref);
    let operation = format!("interactive rebase {branch}");
    repositories
        .run_mutating_operation(repository_id, operation, events, move |repo_path| {
            interactive_rebase::start_interactive_rebase(
                &runner,
                &repo_path,
                &StartInteractiveRebaseArgs {
                    base_oid: &request.base_oid,
                    expected_branch_ref: &request.expected_branch_ref,
                    expected_head_oid: &request.expected_head_oid,
                    expected_upstream_commit_count: request.expected_upstream_commit_count,
                    entries: &request.entries,
                },
            )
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
    expected_head_ref: String,
    expected_head_oid: String,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<OperationActionResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    merge_branch_inner(
        &runner,
        state.repositories(),
        &repository_id,
        MergeRequest {
            branch_ref,
            expected_oid,
            expected_head_ref,
            expected_head_oid,
        },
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
    expected_onto_oid: String,
    expected_head_ref: String,
    expected_head_oid: String,
    state: State<'_, BackendState>,
) -> Result<RebasePlan, CommandError> {
    let runner = state.runner().await?;
    state
        .repositories()
        .run_read_operation(&repository_id, move |repo_path| {
            history_changes::inspect_rebase(
                &runner,
                &repo_path,
                &InspectRebaseArgs {
                    onto_ref: &onto_ref,
                    expected_onto_oid: &expected_onto_oid,
                    expected_head_ref: &expected_head_ref,
                    expected_head_oid: &expected_head_oid,
                },
            )
        })
        .await
}

/// Rebases the current branch onto another branch through the per-repository
/// mutating operation entry point (AC-056, AC-071, AC-093).
#[expect(
    clippy::too_many_arguments,
    reason = "Tauri command receives flat IPC arguments from invoke()"
)]
#[tauri::command]
pub(crate) async fn rebase_current_branch(
    repository_id: RepositoryId,
    onto_ref: String,
    expected_branch_ref: String,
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
            expected_branch_ref,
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
    expected_head_ref: Option<String>,
    expected_head_oid: String,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<OperationActionResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    cherry_pick_commit_inner(
        &runner,
        state.repositories(),
        &repository_id,
        CherryPickRequest {
            commit,
            expected_head_ref,
            expected_head_oid,
        },
        &events,
    )
    .await
}

/// Inspects an ancestor-of-`HEAD` interactive rebase range, oldest first,
/// refusing merge commits and reporting upstream commits (AC-058, AC-060, AC-061).
#[tauri::command]
pub(crate) async fn inspect_interactive_rebase(
    repository_id: RepositoryId,
    base_commit: String,
    expected_head_ref: String,
    expected_head_oid: String,
    state: State<'_, BackendState>,
) -> Result<InteractiveRebasePlan, CommandError> {
    let runner = state.runner().await?;
    state
        .repositories()
        .run_read_operation(&repository_id, move |repo_path| {
            interactive_rebase::inspect_interactive_rebase(
                &runner,
                &repo_path,
                &InspectInteractiveRebaseArgs {
                    base_commit: &base_commit,
                    expected_head_ref: &expected_head_ref,
                    expected_head_oid: &expected_head_oid,
                },
            )
        })
        .await
}

/// Executes a confirmed interactive rebase through the per-repository mutating
/// operation entry point without opening any external editor
/// (AC-059, AC-060, AC-061, AC-071, AC-093).
#[expect(
    clippy::too_many_arguments,
    reason = "Tauri command receives flat IPC arguments from invoke()"
)]
#[tauri::command]
pub(crate) async fn start_interactive_rebase(
    repository_id: RepositoryId,
    base_oid: String,
    expected_branch_ref: String,
    expected_head_oid: String,
    expected_upstream_commit_count: u32,
    entries: Vec<InteractiveRebaseEntry>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<OperationActionResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    start_interactive_rebase_inner(
        &runner,
        state.repositories(),
        &repository_id,
        StartInteractiveRebaseRequest {
            base_oid,
            expected_branch_ref,
            expected_head_oid,
            expected_upstream_commit_count,
            entries,
        },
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

    fn setup_merge_repo_with_blocking_hook(
        runner: &ProcessRunner,
        repo_dir: &Path,
        started_marker: &Path,
        release_marker: &Path,
    ) -> (String, String) {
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

        fs::write(repo_dir.join("base.txt"), "base\n").expect("write base");
        git_run(runner, repo_dir, ["add", "base.txt"]);
        git_run(runner, repo_dir, ["commit", "-m", "base"]);

        git_run(runner, repo_dir, ["switch", "-c", "topic"]);
        fs::write(repo_dir.join("topic.txt"), "topic\n").expect("write topic");
        git_run(runner, repo_dir, ["add", "topic.txt"]);
        git_run(runner, repo_dir, ["commit", "-m", "topic"]);
        let topic_tip = git_run(runner, repo_dir, ["rev-parse", "HEAD"]);

        git_run(runner, repo_dir, ["switch", "main"]);
        fs::write(repo_dir.join("main.txt"), "main\n").expect("write main");
        git_run(runner, repo_dir, ["add", "main.txt"]);
        git_run(runner, repo_dir, ["commit", "-m", "main"]);
        let main_tip = git_run(runner, repo_dir, ["rev-parse", "HEAD"]);

        let hooks_dir = repo_dir.join(".git/hooks");
        fs::create_dir_all(&hooks_dir).expect("create hooks dir");
        git_run(
            runner,
            repo_dir,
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
        (main_tip, topic_tip)
    }

    #[test]
    fn merge_holds_operation_lock_emits_events_and_delays_auto_fetch() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            let started_marker = temp.path().join("hook-started");
            let release_marker = temp.path().join("hook-release");
            let (main_tip, topic_tip) = setup_merge_repo_with_blocking_hook(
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
            let merge_handle = tauri::async_runtime::spawn(async move {
                merge_branch_inner(
                    &r1,
                    &rep1,
                    &id1,
                    MergeRequest {
                        branch_ref: "refs/heads/topic".to_owned(),
                        expected_oid: topic_tip,
                        expected_head_ref: "refs/heads/main".to_owned(),
                        expected_head_oid: main_tip,
                    },
                    &s1,
                )
                .await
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

    fn setup_interactive_rebase_repo_with_blocking_hook(
        runner: &ProcessRunner,
        repo_dir: &Path,
        started_marker: &Path,
        release_marker: &Path,
    ) -> (String, String) {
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

        fs::write(repo_dir.join("base.txt"), "base\n").expect("write base");
        git_run(runner, repo_dir, ["add", "base.txt"]);
        git_run(runner, repo_dir, ["commit", "-m", "base"]);
        let base_oid = git_run(runner, repo_dir, ["rev-parse", "HEAD"]);

        fs::write(repo_dir.join("one.txt"), "one\n").expect("write one");
        git_run(runner, repo_dir, ["add", "one.txt"]);
        git_run(runner, repo_dir, ["commit", "-m", "one"]);
        let one_oid = git_run(runner, repo_dir, ["rev-parse", "HEAD"]);

        let hooks_dir = repo_dir.join(".git/hooks");
        fs::create_dir_all(&hooks_dir).expect("create hooks dir");
        git_run(
            runner,
            repo_dir,
            ["config", "core.hooksPath", &hooks_dir.to_string_lossy()],
        );
        let hook_path = hooks_dir.join("post-rewrite");
        let hook_script = format!(
            "#!/bin/sh\ntouch '{}'\ni=0\nwhile [ ! -f '{}' ] && [ \"$i\" -lt 500 ]; do\n  sleep 0.01\n  i=$((i + 1))\ndone\nexit 0\n",
            started_marker.display(),
            release_marker.display()
        );
        fs::write(&hook_path, hook_script).expect("write hook");
        let mut perms = fs::metadata(&hook_path).expect("stat hook").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&hook_path, perms).expect("chmod hook");
        (base_oid, one_oid)
    }

    #[test]
    fn interactive_rebase_holds_operation_lock_emits_events_and_delays_auto_fetch() {
        use crate::git::interactive_rebase::InteractiveRebaseAction;

        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            let started_marker = temp.path().join("hook-started");
            let release_marker = temp.path().join("hook-release");
            let (base_oid, one_oid) = setup_interactive_rebase_repo_with_blocking_hook(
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
            let rebase_handle = tauri::async_runtime::spawn(async move {
                start_interactive_rebase_inner(
                    &r1,
                    &rep1,
                    &id1,
                    StartInteractiveRebaseRequest {
                        base_oid,
                        expected_branch_ref: "refs/heads/main".to_owned(),
                        expected_head_oid: one_oid.clone(),
                        expected_upstream_commit_count: 0,
                        entries: vec![InteractiveRebaseEntry {
                            oid: one_oid,
                            action: InteractiveRebaseAction::Reword,
                            message: Some("reworded one".to_owned()),
                        }],
                    },
                    &s1,
                )
                .await
            });

            wait_for(Duration::from_secs(5), "post-rewrite hook starts", || {
                started_marker.exists()
            });

            std::thread::sleep(Duration::from_millis(160));
            let during = test_sink.snapshot();
            let started_idx = during
                .iter()
                .position(|ev| {
                    ev == &RecordedEvent::OpStarted(
                        session.id.clone(),
                        "interactive rebase main".to_owned(),
                    )
                })
                .expect("OpStarted event must be emitted while rebase runs");
            assert!(
                !during[started_idx + 1..]
                    .iter()
                    .any(|ev| matches!(ev, RecordedEvent::AutoFetch(_, AutoFetchState::Running))),
                "auto-fetch must wait while interactive rebase is running"
            );

            fs::write(&release_marker, b"go").expect("release hook");
            let rebase_res = rebase_handle
                .await
                .expect("join rebase")
                .expect("rebase succeeds");
            assert_eq!(rebase_res.outcome, OperationActionOutcome::Completed);
            assert!(test_sink.snapshot().contains(&RecordedEvent::OpFinished(
                session.id.clone(),
                "interactive rebase main".to_owned(),
                true,
            )));
        });
    }
}
