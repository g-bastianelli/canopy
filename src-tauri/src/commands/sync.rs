use std::sync::Arc;

use tauri::{AppHandle, State};

use crate::commands::BackendState;
use crate::git::error::CommandError;
use crate::git::fetch::{self, FetchResult};
use crate::git::pull::{
    self, PullExplicitTarget, PullResult, PullStrategy, PullTarget, RepositoryPullTarget,
};
use crate::git::push::{self, PushMode, PushResult, PushTarget, RepositoryPushTarget};
use crate::git::runner::ProcessRunner;
use crate::repositories::events::{
    AutoFetchStatusEvent, RepositoryEventSink, SyncTriggeredEvent, TauriEventSink,
};
use crate::repositories::registry::{RepositoryId, RepositoryRegistry};

pub(crate) async fn fetch_all_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<FetchResult, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_manual_fetch(repository_id, "fetch", events, move |repo_path| {
            fetch::run_fetch(&runner, &repo_path)
        })
        .await
}

/// Fetches every remote with `--prune` through the per-repository mutating
/// operation entry point (AC-038, AC-046, AC-071, AC-080).
#[tauri::command]
pub(crate) async fn fetch_all(
    repository_id: RepositoryId,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<FetchResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    fetch_all_inner(&runner, state.repositories(), &repository_id, &events).await
}

/// Returns the latest automatic-fetch state for each open repository session.
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri passes managed state arguments by value"
)]
pub(crate) fn get_auto_fetch_statuses(state: State<'_, BackendState>) -> Vec<AutoFetchStatusEvent> {
    state.repositories().auto_fetch_statuses()
}

/// Returns the latest D3 sync trigger (`tabOpen`, `manualFetch`, `autoFetch`)
/// for each open repository session.
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri passes managed state arguments by value"
)]
pub(crate) fn get_latest_sync_triggers(state: State<'_, BackendState>) -> Vec<SyncTriggeredEvent> {
    state.repositories().latest_sync_triggers()
}

#[expect(
    clippy::too_many_arguments,
    reason = "verifies branch, upstream, and optional explicit remote target identities"
)]
pub(crate) async fn pull_current_branch_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    strategy: PullStrategy,
    expected_branch_identity: Option<String>,
    expected_upstream_identity: Option<String>,
    explicit_target: Option<PullExplicitTarget>,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<PullResult, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_mutating_fetch_operation(
            repository_id,
            strategy.operation_name(),
            events,
            move |repo_path| {
                pull::run_pull_with_target(
                    &runner,
                    &repo_path,
                    strategy,
                    expected_branch_identity.as_deref(),
                    expected_upstream_identity.as_deref(),
                    explicit_target.as_ref(),
                )
            },
        )
        .await
}

/// Updates the current branch from its upstream using the repository's config
/// or a one-shot strategy (`rebase` / `merge`) through the per-repository
/// mutating operation entry point (AC-041, AC-042, AC-087, AC-046, AC-071).
#[tauri::command]
pub(crate) async fn pull_current_branch(
    repository_id: RepositoryId,
    strategy: PullStrategy,
    expected_branch_identity: Option<String>,
    expected_upstream_identity: Option<String>,
    explicit_target: Option<PullExplicitTarget>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<PullResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    pull_current_branch_inner(
        &runner,
        state.repositories(),
        &repository_id,
        strategy,
        expected_branch_identity,
        expected_upstream_identity,
        explicit_target,
        &events,
    )
    .await
}

pub(crate) async fn get_pull_target_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
) -> Result<PullTarget, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_read_operation(repository_id, move |repo_path| {
            pull::read_pull_target(&runner, &repo_path)
        })
        .await
}

/// Reads whether Pull is available for the current branch of `repository_id`.
#[tauri::command]
pub(crate) async fn get_pull_target(
    repository_id: RepositoryId,
    state: State<'_, BackendState>,
) -> Result<PullTarget, CommandError> {
    let runner = state.runner().await?;
    get_pull_target_inner(&runner, state.repositories(), &repository_id).await
}

pub(crate) async fn get_pull_targets_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
) -> Vec<RepositoryPullTarget> {
    let sessions = repositories.list();
    let mut results = Vec::with_capacity(sessions.len());
    for session in sessions {
        match get_pull_target_inner(runner, repositories, &session.id).await {
            Ok(target) => results.push(RepositoryPullTarget {
                repository_id: session.id,
                target,
            }),
            Err(error) => {
                if error != CommandError::repository_not_found(session.id.as_str()) {
                    results.push(RepositoryPullTarget {
                        repository_id: session.id,
                        target: PullTarget::Unavailable { error },
                    });
                }
            }
        }
    }
    results
}

/// Reads Pull availability for every currently open repository session.
#[tauri::command]
pub(crate) async fn get_pull_targets(
    state: State<'_, BackendState>,
) -> Result<Vec<RepositoryPullTarget>, CommandError> {
    let runner = state.runner().await?;
    Ok(get_pull_targets_inner(&runner, state.repositories()).await)
}

pub(crate) async fn push_current_branch_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
    mode: PushMode,
    events: &Arc<dyn RepositoryEventSink>,
) -> Result<PushResult, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_mutating_fetch_operation(
            repository_id,
            mode.operation_name(),
            events,
            move |repo_path| push::run_push(&runner, &repo_path, &mode),
        )
        .await
}

/// Pushes the checked-out branch to its upstream or selected remote through the
/// per-repository mutating operation entry point (AC-043, AC-044, AC-045,
/// AC-046, AC-071, AC-074, AC-075, AC-084).
#[tauri::command]
pub(crate) async fn push_current_branch(
    repository_id: RepositoryId,
    mode: PushMode,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<PushResult, CommandError> {
    let runner = state.runner().await?;
    let events: Arc<dyn RepositoryEventSink> = Arc::new(TauriEventSink::new(app_handle));
    push_current_branch_inner(&runner, state.repositories(), &repository_id, mode, &events).await
}

pub(crate) async fn get_push_target_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
) -> Result<PushTarget, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_read_operation(repository_id, move |repo_path| {
            push::read_push_target(&runner, &repo_path)
        })
        .await
}

/// Reads whether Push is available for the current branch of `repository_id`.
#[tauri::command]
pub(crate) async fn get_push_target(
    repository_id: RepositoryId,
    state: State<'_, BackendState>,
) -> Result<PushTarget, CommandError> {
    let runner = state.runner().await?;
    get_push_target_inner(&runner, state.repositories(), &repository_id).await
}

pub(crate) async fn get_push_targets_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
) -> Vec<RepositoryPushTarget> {
    let sessions = repositories.list();
    let mut results = Vec::with_capacity(sessions.len());
    for session in sessions {
        match get_push_target_inner(runner, repositories, &session.id).await {
            Ok(target) => results.push(RepositoryPushTarget {
                repository_id: session.id,
                target,
            }),
            Err(error) => {
                if error != CommandError::repository_not_found(session.id.as_str()) {
                    results.push(RepositoryPushTarget {
                        repository_id: session.id,
                        target: PushTarget::Unavailable { error },
                    });
                }
            }
        }
    }
    results
}

/// Reads Push availability for every currently open repository session.
#[tauri::command]
pub(crate) async fn get_push_targets(
    state: State<'_, BackendState>,
) -> Result<Vec<RepositoryPushTarget>, CommandError> {
    let runner = state.runner().await?;
    Ok(get_push_targets_inner(&runner, state.repositories()).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::commit::{CommitRequest, create_commit_inner};
    use crate::git::runner::GitRunMode;
    use crate::repositories::events::{
        AutoFetchState, OperationFinishedEvent, OperationStartedEvent, RepositoryChangedEvent,
        SyncTrigger,
    };
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, PoisonError};
    use std::time::{Duration, Instant};
    use tempfile::TempDir;

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum RecordedSyncEvent {
        RepoChanged(RepositoryId),
        OpStarted(RepositoryId, String),
        OpFinished(RepositoryId, String, bool),
        AutoFetch(RepositoryId, AutoFetchState),
        SyncTriggered(RepositoryId, SyncTrigger),
    }

    #[derive(Default)]
    struct SyncTestEventSink {
        events: Mutex<Vec<RecordedSyncEvent>>,
    }

    impl SyncTestEventSink {
        fn snapshot(&self) -> Vec<RecordedSyncEvent> {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone()
        }

        fn len(&self) -> usize {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .len()
        }
    }

    impl RepositoryEventSink for SyncTestEventSink {
        fn emit_repository_changed(&self, payload: &RepositoryChangedEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedSyncEvent::RepoChanged(
                    payload.repository_id.clone(),
                ));
        }

        fn emit_operation_started(&self, payload: &OperationStartedEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedSyncEvent::OpStarted(
                    payload.repository_id.clone(),
                    payload.operation.clone(),
                ));
        }

        fn emit_operation_finished(&self, payload: &OperationFinishedEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedSyncEvent::OpFinished(
                    payload.repository_id.clone(),
                    payload.operation.clone(),
                    payload.succeeded,
                ));
        }

        fn emit_auto_fetch_status(&self, payload: &AutoFetchStatusEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedSyncEvent::AutoFetch(
                    payload.repository_id.clone(),
                    payload.status.clone(),
                ));
        }

        fn emit_sync_triggered(&self, payload: &SyncTriggeredEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedSyncEvent::SyncTriggered(
                    payload.repository_id.clone(),
                    payload.trigger,
                ));
        }
    }

    fn real_git_runner() -> Arc<ProcessRunner> {
        let env = ShellEnv::detect();
        assert!(env.executable(ExecutableKind::Git).is_some());
        Arc::new(ProcessRunner::new(Arc::new(env)))
    }

    fn git_commit(runner: &ProcessRunner, dir: &Path, file: &str, contents: &str, msg: &str) {
        fs::write(dir.join(file), contents).expect("write file");
        runner
            .run_git(dir, GitRunMode::Mutation, ["add", file])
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
                    msg,
                ],
            )
            .expect("git commit");
    }

    fn init_repo(runner: &ProcessRunner, dir: &Path) {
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
        git_commit(runner, dir, "README.md", "hello\n", "initial");
    }

    fn init_bare(runner: &ProcessRunner, dir: &Path) {
        fs::create_dir_all(dir).expect("create bare dir");
        runner
            .run_git(dir, GitRunMode::Mutation, ["init", "--bare", "-b", "main"])
            .expect("git init --bare");
    }

    fn list_refs(runner: &ProcessRunner, dir: &Path, prefix: &str) -> Vec<String> {
        let out = runner
            .run_git(
                dir,
                GitRunMode::Read,
                ["for-each-ref", "--format=%(refname:short)", prefix],
            )
            .expect("for-each-ref");
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect()
    }

    fn write_executable(path: &Path, content: &str) {
        fs::write(path, content).expect("write script");
        let mut perms = fs::metadata(path).expect("stat script").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(path, perms).expect("chmod script");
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
            "#!/bin/sh
touch '{}'
i=0
while [ ! -f '{}' ] && [ \"$i\" -lt 500 ]; do
  sleep 0.01
  i=$((i + 1))
done
exit 0
",
            started_marker.display(),
            release_marker.display()
        );
        write_executable(&hook_path, &hook_script);
    }

    fn setup_cloned_repo_with_bare_remote(
        runner: &ProcessRunner,
        temp: &TempDir,
    ) -> (PathBuf, PathBuf, PathBuf) {
        let bare = temp.path().join("origin.git");
        let seed = temp.path().join("seed");
        let local = temp.path().join("local");

        init_bare(runner, &bare);
        init_repo(runner, &seed);
        runner
            .run_git(
                &seed,
                GitRunMode::Mutation,
                ["remote", "add", "origin", &bare.to_string_lossy()],
            )
            .expect("add origin");
        runner
            .run_git(
                &seed,
                GitRunMode::Mutation,
                ["push", "-u", "origin", "main"],
            )
            .expect("push main");
        runner
            .run_git(
                temp.path(),
                GitRunMode::Mutation,
                ["clone", &bare.to_string_lossy(), &local.to_string_lossy()],
            )
            .expect("clone local");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "user.name", "Canopy Test"],
            )
            .expect("set local user.name");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "user.email", "test@example.com"],
            )
            .expect("set local user.email");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "commit.gpgsign", "false"],
            )
            .expect("disable local gpgsign");

        (bare, seed, local)
    }

    #[test]
    fn manual_fetch_prunes_deleted_remote_ref_and_emits_sync_trigger() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let (_bare, seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

            runner
                .run_git(&seed, GitRunMode::Mutation, ["checkout", "-b", "feat/gone"])
                .expect("checkout feat/gone");
            git_commit(&runner, &seed, "gone.txt", "gone\n", "gone");
            runner
                .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "feat/gone"])
                .expect("push feat/gone");

            runner
                .run_git(&local, GitRunMode::Mutation, ["fetch", "--all"])
                .expect("initial fetch");
            assert!(
                list_refs(&runner, &local, "refs/remotes").contains(&"origin/feat/gone".to_owned())
            );

            runner
                .run_git(
                    &seed,
                    GitRunMode::Mutation,
                    ["push", "origin", "--delete", "feat/gone"],
                )
                .expect("delete remote feat/gone");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let registries = Arc::new(RepositoryRegistry::with_event_sink(Arc::clone(&sink)));
            let session = registries
                .open(&runner, local.clone())
                .await
                .expect("open local repo");

            let result = fetch_all_inner(&runner, &registries, &session.id, &sink)
                .await
                .expect("manual fetch succeeds");
            assert_eq!(
                result.command,
                "git fetch --all --prune --no-prune-tags --no-recurse-submodules"
            );
            assert!(
                !list_refs(&runner, &local, "refs/remotes")
                    .contains(&"origin/feat/gone".to_owned())
            );

            let snapshot = test_sink.snapshot();
            assert!(snapshot.contains(&RecordedSyncEvent::SyncTriggered(
                session.id.clone(),
                SyncTrigger::TabOpen,
            )));
            assert!(snapshot.contains(&RecordedSyncEvent::SyncTriggered(
                session.id.clone(),
                SyncTrigger::ManualFetch,
            )));
            assert!(snapshot.contains(&RecordedSyncEvent::OpStarted(
                session.id.clone(),
                "fetch".to_owned(),
            )));
            assert!(snapshot.contains(&RecordedSyncEvent::OpFinished(
                session.id.clone(),
                "fetch".to_owned(),
                true,
            )));
        });
    }

    #[test]
    fn auto_fetch_waits_while_user_mutation_is_running_and_runs_afterwards() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let (_bare, seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

            let started_marker = temp.path().join("hook-started");
            let release_marker = temp.path().join("hook-release");
            install_blocking_pre_commit_hook(&runner, &local, &started_marker, &release_marker);

            fs::write(local.join("work.txt"), "staged\n").expect("write staged file");
            runner
                .run_git(&local, GitRunMode::Mutation, ["add", "work.txt"])
                .expect("stage work.txt");

            // Push a new remote branch on `seed` BEFORE opening the session so
            // `create_commit_inner` acquires the mutation lock immediately
            // within the auto-fetch interval window.
            runner
                .run_git(
                    &seed,
                    GitRunMode::Mutation,
                    ["checkout", "-b", "feat/after-commit"],
                )
                .expect("checkout feat/after-commit");
            git_commit(&runner, &seed, "after.txt", "after\n", "after commit");
            runner
                .run_git(
                    &seed,
                    GitRunMode::Mutation,
                    ["push", "origin", "feat/after-commit"],
                )
                .expect("push feat/after-commit");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let registries = Arc::new(RepositoryRegistry::with_event_sink_and_interval(
                Arc::clone(&sink),
                Duration::from_millis(120),
            ));
            let session = registries
                .open(&runner, local.clone())
                .await
                .expect("open repo");

            let (cr, crep, csink, cid) = (
                Arc::clone(&runner),
                Arc::clone(&registries),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let commit_handle = tauri::async_runtime::spawn(async move {
                create_commit_inner(
                    &cr,
                    &crep,
                    &cid,
                    CommitRequest {
                        summary: "slow commit".to_owned(),
                        description: String::new(),
                        amend: false,
                        expected_head_hash: None,
                    },
                    &csink,
                )
                .await
            });

            wait_for_condition(Duration::from_secs(5), "pre-commit hook start", || {
                started_marker.exists()
            });

            // Wait past the 120ms auto-fetch interval while commit is still holding the lock.
            std::thread::sleep(Duration::from_millis(240));
            assert!(
                !test_sink.snapshot().iter().any(|event| matches!(
                    event,
                    RecordedSyncEvent::AutoFetch(_, AutoFetchState::Running)
                )),
                "auto-fetch must wait while user commit is running (AC-071)"
            );

            fs::write(&release_marker, b"go").expect("release commit hook");
            commit_handle
                .await
                .expect("join commit")
                .expect("commit succeeds");

            wait_for_condition(
                Duration::from_secs(5),
                "auto-fetch completes after commit",
                || {
                    list_refs(&runner, &local, "refs/remotes")
                        .contains(&"origin/feat/after-commit".to_owned())
                },
            );
        });
    }

    #[test]
    fn user_mutation_stops_running_auto_fetch_and_resumes_at_next_interval() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let (_bare, _seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

            // Custom upload-pack wrapper: on its first run it records a marker,
            // traps SIGTERM (or exits cleanly), and blocks for 30s unless stopped.
            let upload_started = temp.path().join("upload-started");
            let upload_once = temp.path().join("upload-once");
            let upload_wrapper = temp.path().join("upload-pack-wrapper.sh");
            let wrapper_script = format!(
                "#!/bin/sh
if [ ! -f '{once}' ]; then
  touch '{once}'
  touch '{started}'
  trap 'exit 143' TERM
  sleep 30
  exit 0
fi
exec git-upload-pack \"$@\"
",
                once = upload_once.display(),
                started = upload_started.display()
            );
            write_executable(&upload_wrapper, &wrapper_script);
            runner
                .run_git(
                    &local,
                    GitRunMode::Mutation,
                    [
                        "config",
                        "remote.origin.uploadpack",
                        &upload_wrapper.to_string_lossy(),
                    ],
                )
                .expect("configure custom uploadpack");

            fs::write(local.join("new.txt"), "hello\n").expect("write new file");
            runner
                .run_git(&local, GitRunMode::Mutation, ["add", "new.txt"])
                .expect("stage new file");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let registries = Arc::new(RepositoryRegistry::with_event_sink_and_interval(
                Arc::clone(&sink),
                Duration::from_millis(80),
            ));
            let session = registries
                .open(&runner, local.clone())
                .await
                .expect("open repo");

            wait_for_condition(
                Duration::from_secs(5),
                "first auto-fetch starts blocking upload-pack",
                || upload_started.exists(),
            );

            let commit_start = Instant::now();
            create_commit_inner(
                &runner,
                &registries,
                &session.id,
                CommitRequest {
                    summary: "interrupt auto-fetch".to_owned(),
                    description: String::new(),
                    amend: false,
                    expected_head_hash: None,
                },
                &sink,
            )
            .await
            .expect("commit succeeds promptly");

            assert!(
                commit_start.elapsed() < Duration::from_secs(3),
                "user commit must not wait for 30s auto-fetch: {:?}",
                commit_start.elapsed()
            );
            assert!(
                !test_sink.snapshot().iter().any(|event| matches!(
                    event,
                    RecordedSyncEvent::AutoFetch(_, AutoFetchState::Failed { .. })
                )),
                "preempted auto-fetch must not report failure (AC-080)"
            );

            // Auto-fetch runs again on the next interval without error.
            wait_for_condition(
                Duration::from_secs(5),
                "auto-fetch runs again at next interval",
                || {
                    test_sink.snapshot().iter().any(|event| {
                        matches!(
                            event,
                            RecordedSyncEvent::SyncTriggered(_, SyncTrigger::AutoFetch)
                        )
                    })
                },
            );
        });
    }

    #[test]
    fn failed_auto_fetch_reports_error_and_recovers_on_next_interval() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let (bare, _seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);
            let missing_remote = temp.path().join("temporarily-missing.git");
            runner
                .run_git(
                    &local,
                    GitRunMode::Mutation,
                    [
                        "remote",
                        "set-url",
                        "origin",
                        &missing_remote.to_string_lossy(),
                    ],
                )
                .expect("point origin to missing path");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let registries = Arc::new(RepositoryRegistry::with_event_sink_and_interval(
                Arc::clone(&sink),
                Duration::from_millis(80),
            ));
            let _session = registries
                .open(&runner, local.clone())
                .await
                .expect("open repo");

            wait_for_condition(Duration::from_secs(5), "auto-fetch reports failure", || {
                test_sink.snapshot().iter().any(|event| {
                    matches!(
                        event,
                        RecordedSyncEvent::AutoFetch(_, AutoFetchState::Failed { .. })
                    )
                })
            });

            // Restore the remote URL and verify auto-fetch recovers to Idle on next interval.
            runner
                .run_git(
                    &local,
                    GitRunMode::Mutation,
                    ["remote", "set-url", "origin", &bare.to_string_lossy()],
                )
                .expect("restore origin url");

            wait_for_condition(
                Duration::from_secs(5),
                "auto-fetch recovers to Idle",
                || {
                    let snapshot = test_sink.snapshot();
                    let failed_idx = snapshot.iter().position(|event| {
                        matches!(
                            event,
                            RecordedSyncEvent::AutoFetch(_, AutoFetchState::Failed { .. })
                        )
                    });
                    failed_idx.is_some_and(|idx| {
                        snapshot[idx + 1..].iter().any(|event| {
                            matches!(event, RecordedSyncEvent::AutoFetch(_, AutoFetchState::Idle))
                        })
                    })
                },
            );
        });
    }

    #[test]
    fn closing_repository_stops_auto_fetch_with_no_post_close_events() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let (_bare, _seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

            let upload_started = temp.path().join("close-upload-started");
            let upload_wrapper = temp.path().join("close-upload-pack.sh");
            let wrapper_script = format!(
                "#!/bin/sh
touch '{started}'
trap 'exit 143' TERM
sleep 30
",
                started = upload_started.display()
            );
            write_executable(&upload_wrapper, &wrapper_script);
            runner
                .run_git(
                    &local,
                    GitRunMode::Mutation,
                    [
                        "config",
                        "remote.origin.uploadpack",
                        &upload_wrapper.to_string_lossy(),
                    ],
                )
                .expect("configure blocking uploadpack");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let registries = Arc::new(RepositoryRegistry::with_event_sink_and_interval(
                Arc::clone(&sink),
                Duration::from_millis(60),
            ));
            let session = registries.open(&runner, local).await.expect("open repo");

            wait_for_condition(
                Duration::from_secs(5),
                "auto-fetch starts before close",
                || upload_started.exists(),
            );

            registries.close(&session.id).expect("close repo");
            let count_at_close = test_sink.len();
            assert_eq!(registries.auto_fetch_statuses(), Vec::new());
            assert_eq!(registries.latest_sync_triggers(), Vec::new());

            std::thread::sleep(Duration::from_millis(200));
            assert_eq!(
                test_sink.len(),
                count_at_close,
                "no auto-fetch events may fire after closing a tab (AC-004)"
            );
        });
    }

    #[test]
    fn linked_worktrees_share_fetch_coordination_and_shutdown_stops_workers() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let temp = TempDir::new().expect("temp dir");
            let (_bare, _seed, local_main) = setup_cloned_repo_with_bare_remote(&runner, &temp);
            let linked_wt = temp.path().join("linked-wt");
            runner
                .run_git(
                    &local_main,
                    GitRunMode::Mutation,
                    [
                        "worktree",
                        "add",
                        &linked_wt.to_string_lossy(),
                        "-b",
                        "wt-branch",
                    ],
                )
                .expect("create linked worktree");

            let upload_started = temp.path().join("wt-upload-started");
            let upload_killed = temp.path().join("wt-upload-killed");
            let upload_wrapper = temp.path().join("wt-upload-pack.sh");
            let wrapper_script = format!(
                "#!/bin/sh
touch '{started}'
trap 'touch \"{killed}\"; exit 143' TERM
sleep 30
",
                started = upload_started.display(),
                killed = upload_killed.display()
            );
            write_executable(&upload_wrapper, &wrapper_script);
            runner
                .run_git(
                    &local_main,
                    GitRunMode::Mutation,
                    [
                        "config",
                        "remote.origin.uploadpack",
                        &upload_wrapper.to_string_lossy(),
                    ],
                )
                .expect("configure blocking uploadpack");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let registries = Arc::new(RepositoryRegistry::with_event_sink_and_interval(
                Arc::clone(&sink),
                Duration::from_millis(60),
            ));
            let main_session = registries
                .open(&runner, local_main.clone())
                .await
                .expect("open main worktree");
            let wt_session = registries
                .open(&runner, linked_wt.clone())
                .await
                .expect("open linked worktree");
            assert_ne!(main_session.id, wt_session.id);

            wait_for_condition(
                Duration::from_secs(5),
                "auto-fetch starts on one worktree before mutation in the other",
                || upload_started.exists(),
            );

            // Restore fast upload-pack before a user mutation runs from the sibling worktree.
            runner
                .run_git(
                    &local_main,
                    GitRunMode::Mutation,
                    ["config", "--unset", "remote.origin.uploadpack"],
                )
                .expect("unset blocking uploadpack");

            let result = fetch_all_inner(&runner, &registries, &wt_session.id, &sink)
                .await
                .expect("manual fetch from linked worktree preempts sibling auto-fetch");
            assert_eq!(
                result.command,
                "git fetch --all --prune --no-prune-tags --no-recurse-submodules"
            );
            assert!(
                upload_killed.exists(),
                "sibling auto-fetch must be cancelled via shared common_git_dir coordination"
            );

            drop(registries);
            let count_after_drop = test_sink.len();
            std::thread::sleep(Duration::from_millis(160));
            assert_eq!(
                test_sink.len(),
                count_after_drop,
                "dropping RepositoryRegistry must stop workers without waiting for close()"
            );
        });
    }

    fn isolated_git_runner(dir: &Path) -> Arc<ProcessRunner> {
        use crate::shell_env::{PathSource, ResolvedExecutables};
        use std::os::unix::ffi::OsStrExt;

        let base_runner = real_git_runner();
        let real_git = base_runner
            .shell_env()
            .executable(ExecutableKind::Git)
            .expect("real git");
        let quote = |path: &Path| -> Vec<u8> {
            let mut out = Vec::from(b"'");
            for &byte in path.as_os_str().as_bytes() {
                if byte == b'\'' {
                    out.extend_from_slice(b"'\\''");
                } else {
                    out.push(byte);
                }
            }
            out.push(b'\'');
            out
        };
        let mut script = Vec::from(
            b"#!/bin/sh\nexport GIT_CONFIG_GLOBAL=/dev/null\nexport GIT_CONFIG_NOSYSTEM=1\nexec ",
        );
        script.extend_from_slice(&quote(real_git));
        script.extend_from_slice(b" \"$@\"\n");

        let wrapper = dir.join("git-sync-isolated.sh");
        write_executable(&wrapper, &String::from_utf8_lossy(&script));
        Arc::new(ProcessRunner::new(Arc::new(ShellEnv::with_executables(
            base_runner.shell_env().path().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(wrapper),
                gh: None,
                paradev: None,
            },
        ))))
    }

    #[test]
    fn pull_emits_operation_events_and_classifies_divergence_without_running_pull() {
        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let runner = isolated_git_runner(temp.path());
            let (_bare, seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

            git_commit(&runner, &seed, "r1.txt", "r1\n", "remote ff");
            runner
                .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
                .expect("push r1");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let registries = Arc::new(RepositoryRegistry::with_event_sink(Arc::clone(&sink)));
            let session = registries
                .open(&runner, local.clone())
                .await
                .expect("open repo");

            let target = get_pull_target_inner(&runner, &registries, &session.id)
                .await
                .expect("read pull target");
            assert_eq!(
                target,
                PullTarget::Available {
                    branch: "main".to_owned(),
                    upstream: "origin/main".to_owned(),
                }
            );

            let ff_res = pull_current_branch_inner(
                &runner,
                &registries,
                &session.id,
                PullStrategy::Default,
                None,
                None,
                None,
                &sink,
            )
            .await
            .expect("fast-forward pull succeeds");
            assert!(!ff_res.stopped_with_conflicts);

            // Diverge local and remote.
            git_commit(&runner, &seed, "r2.txt", "r2\n", "remote diverge");
            runner
                .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
                .expect("push r2");
            git_commit(&runner, &local, "l1.txt", "l1\n", "local diverge");

            let div_err = pull_current_branch_inner(
                &runner,
                &registries,
                &session.id,
                PullStrategy::Default,
                None,
                None,
                None,
                &sink,
            )
            .await
            .expect_err("divergent pull without strategy fails");
            let info = match &div_err.failure_class {
                crate::git::error::FailureClass::DivergentPullWithoutStrategy(info) => Some(info),
                _ => None,
            }
            .expect("expected DivergentPullWithoutStrategy");
            assert_eq!(info.ahead, 1);
            assert_eq!(info.behind, 1);
            let (branch_id, upstream_id) =
                (info.branch_identity.clone(), info.upstream_identity.clone());

            let rebase_res = pull_current_branch_inner(
                &runner,
                &registries,
                &session.id,
                PullStrategy::Rebase,
                Some(branch_id),
                Some(upstream_id),
                None,
                &sink,
            )
            .await
            .expect("explicit rebase pull succeeds");
            assert_eq!(rebase_res.command, "git pull --rebase");

            let snapshot = test_sink.snapshot();
            for expected in [
                RecordedSyncEvent::OpStarted(session.id.clone(), "pull".to_owned()),
                RecordedSyncEvent::OpFinished(session.id.clone(), "pull".to_owned(), true),
                RecordedSyncEvent::OpFinished(session.id.clone(), "pull".to_owned(), false),
                RecordedSyncEvent::OpStarted(session.id.clone(), "pull with rebase".to_owned()),
                RecordedSyncEvent::OpFinished(
                    session.id.clone(),
                    "pull with rebase".to_owned(),
                    true,
                ),
            ] {
                assert!(snapshot.contains(&expected), "missing event: {expected:?}");
            }
        });
    }

    #[test]
    fn commit_delays_pull_while_holding_operation_lock() {
        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let runner = isolated_git_runner(temp.path());
            let (_bare, seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

            let started_marker = temp.path().join("pull-commit-started");
            let release_marker = temp.path().join("pull-commit-release");
            install_blocking_pre_commit_hook(&runner, &local, &started_marker, &release_marker);

            fs::write(local.join("staged.txt"), "s\n").expect("write staged");
            runner
                .run_git(&local, GitRunMode::Mutation, ["add", "staged.txt"])
                .expect("stage file");

            git_commit(&runner, &seed, "upstream.txt", "u\n", "upstream commit");
            runner
                .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
                .expect("push upstream commit");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let registries = Arc::new(RepositoryRegistry::with_event_sink(Arc::clone(&sink)));
            let session = registries
                .open(&runner, local.clone())
                .await
                .expect("open repo");

            let (cr, crep, csink, cid) = (
                Arc::clone(&runner),
                Arc::clone(&registries),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let commit_handle = tauri::async_runtime::spawn(async move {
                create_commit_inner(
                    &cr,
                    &crep,
                    &cid,
                    CommitRequest {
                        summary: "slow hook commit".to_owned(),
                        description: String::new(),
                        amend: false,
                        expected_head_hash: None,
                    },
                    &csink,
                )
                .await
            });

            wait_for_condition(Duration::from_secs(5), "commit hook started", || {
                started_marker.exists()
            });

            let (pr, prep, psink, pid) = (
                Arc::clone(&runner),
                Arc::clone(&registries),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let pull_handle = tauri::async_runtime::spawn(async move {
                pull_current_branch_inner(
                    &pr,
                    &prep,
                    &pid,
                    PullStrategy::Rebase,
                    None,
                    None,
                    None,
                    &psink,
                )
                .await
            });

            std::thread::sleep(Duration::from_millis(120));
            assert!(
                !test_sink.snapshot().iter().any(|ev| matches!(
                    ev,
                    RecordedSyncEvent::OpStarted(_, op) if op == "pull with rebase"
                )),
                "pull must wait while commit holds the operation lock"
            );

            fs::write(&release_marker, b"go").expect("release hook");
            commit_handle
                .await
                .expect("join commit")
                .expect("commit succeeds");
            let pull_res = pull_handle
                .await
                .expect("join pull")
                .expect("pull succeeds");
            assert_eq!(pull_res.strategy, PullStrategy::Rebase);
        });
    }

    fn install_blocking_upload_pack(
        runner: &ProcessRunner,
        local: &Path,
        temp: &TempDir,
        started: &Path,
        release: &Path,
    ) {
        let wrapper = temp.path().join("pull-upload-pack.sh");
        let script = format!(
            "#!/bin/sh
touch '{}'
i=0
while [ ! -f '{}' ] && [ \"$i\" -lt 500 ]; do
  sleep 0.01
  i=$((i + 1))
done
exec git-upload-pack \"$@\"
",
            started.display(),
            release.display(),
        );
        write_executable(&wrapper, &script);
        runner
            .run_git(
                local,
                GitRunMode::Mutation,
                [
                    "config",
                    "remote.origin.uploadpack",
                    &wrapper.to_string_lossy(),
                ],
            )
            .expect("set blocking uploadpack");
    }

    #[test]
    fn pull_delays_commit_and_auto_fetch_while_running() {
        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let runner = isolated_git_runner(temp.path());
            let (_bare, seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

            git_commit(&runner, &seed, "upstream.txt", "u\n", "upstream commit");
            runner
                .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
                .expect("push upstream commit");

            let pull_upload_started = temp.path().join("pull-upload-started");
            let pull_upload_release = temp.path().join("pull-upload-release");
            install_blocking_upload_pack(
                &runner,
                &local,
                &temp,
                &pull_upload_started,
                &pull_upload_release,
            );

            fs::write(local.join("after-pull.txt"), "a\n").expect("write file");
            runner
                .run_git(&local, GitRunMode::Mutation, ["add", "after-pull.txt"])
                .expect("stage after-pull.txt");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let registries = Arc::new(RepositoryRegistry::with_event_sink_and_interval(
                Arc::clone(&sink),
                Duration::from_millis(80),
            ));
            let session = registries
                .open(&runner, local.clone())
                .await
                .expect("open repo");

            let (pr, prep, psink, pid) = (
                Arc::clone(&runner),
                Arc::clone(&registries),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let pull_handle = tauri::async_runtime::spawn(async move {
                pull_current_branch_inner(
                    &pr,
                    &prep,
                    &pid,
                    PullStrategy::Default,
                    None,
                    None,
                    None,
                    &psink,
                )
                .await
            });

            wait_for_condition(Duration::from_secs(5), "pull upload-pack started", || {
                pull_upload_started.exists()
            });

            let (cr, crep, csink, cid) = (
                Arc::clone(&runner),
                Arc::clone(&registries),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let commit_handle = tauri::async_runtime::spawn(async move {
                create_commit_inner(
                    &cr,
                    &crep,
                    &cid,
                    CommitRequest {
                        summary: "commit after pull".to_owned(),
                        description: String::new(),
                        amend: false,
                        expected_head_hash: None,
                    },
                    &csink,
                )
                .await
            });

            std::thread::sleep(Duration::from_millis(160));
            let snap = test_sink.snapshot();
            assert!(
                !snap.iter().any(|ev| matches!(
                    ev,
                    RecordedSyncEvent::OpStarted(_, op) if op == "commit"
                )),
                "commit must wait while pull holds the operation lock"
            );
            assert!(
                !snap.iter().any(|ev| matches!(
                    ev,
                    RecordedSyncEvent::AutoFetch(_, AutoFetchState::Running)
                )),
                "auto-fetch must delay while pull runs (AC-071)"
            );

            fs::write(&pull_upload_release, b"go").expect("release pull uploadpack");
            pull_handle
                .await
                .expect("join pull")
                .expect("pull succeeds");
            commit_handle
                .await
                .expect("join commit")
                .expect("commit succeeds");
        });
    }

    #[test]
    fn linked_worktree_pull_and_fetch_do_not_overlap_or_emit_manual_fetch() {
        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let runner = isolated_git_runner(temp.path());
            let (_bare, seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

            git_commit(&runner, &seed, "remote.txt", "r\n", "remote update");
            runner
                .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
                .expect("push remote update");

            let worktree = temp.path().join("linked-wt");
            runner
                .run_git(
                    &local,
                    GitRunMode::Mutation,
                    [
                        "worktree",
                        "add",
                        worktree.to_str().expect("wt utf8"),
                        "-b",
                        "wt-branch",
                    ],
                )
                .expect("add linked worktree");

            let upload_started = temp.path().join("wt-pull-started");
            let upload_release = temp.path().join("wt-pull-release");
            install_blocking_upload_pack(&runner, &local, &temp, &upload_started, &upload_release);

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let registries = Arc::new(RepositoryRegistry::with_event_sink(Arc::clone(&sink)));
            let main_session = registries
                .open(&runner, local.clone())
                .await
                .expect("open main worktree");
            let linked_session = registries
                .open(&runner, worktree.clone())
                .await
                .expect("open linked worktree");

            let (pr, prep, psink, pid) = (
                Arc::clone(&runner),
                Arc::clone(&registries),
                Arc::clone(&sink),
                main_session.id.clone(),
            );
            let pull_handle = tauri::async_runtime::spawn(async move {
                pull_current_branch_inner(
                    &pr,
                    &prep,
                    &pid,
                    PullStrategy::Default,
                    None,
                    None,
                    None,
                    &psink,
                )
                .await
            });

            wait_for_condition(Duration::from_secs(5), "pull upload-pack started", || {
                upload_started.exists()
            });

            let (fr, frep, fsink, fid) = (
                Arc::clone(&runner),
                Arc::clone(&registries),
                Arc::clone(&sink),
                linked_session.id.clone(),
            );
            let fetch_handle = tauri::async_runtime::spawn(async move {
                fetch_all_inner(&fr, &frep, &fid, &fsink).await
            });

            std::thread::sleep(Duration::from_millis(120));
            assert!(
                !test_sink.snapshot().iter().any(|ev| matches!(
                    ev,
                    RecordedSyncEvent::OpStarted(id, op)
                        if *id == linked_session.id && op == "fetch"
                )),
                "linked worktree fetch must wait while pull holds shared fetch_lock"
            );

            fs::write(&upload_release, b"go").expect("release upload-pack");
            pull_handle
                .await
                .expect("join pull")
                .expect("pull succeeds");

            assert!(
                !test_sink.snapshot().iter().any(|ev| matches!(
                    ev,
                    RecordedSyncEvent::SyncTriggered(id, SyncTrigger::ManualFetch)
                        if *id == main_session.id
                )),
                "pull must not emit SyncTrigger::ManualFetch"
            );

            fetch_handle
                .await
                .expect("join fetch")
                .expect("fetch succeeds");
        });
    }

    #[test]
    fn get_pull_targets_isolates_failing_repository_as_unavailable() {
        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let runner = isolated_git_runner(temp.path());
            let (_bare, _seed, healthy) = setup_cloned_repo_with_bare_remote(&runner, &temp);
            let broken = temp.path().join("broken-repo");
            fs::create_dir_all(&broken).expect("create broken repo dir");
            runner
                .run_git(&broken, GitRunMode::Mutation, ["init", "-b", "main"])
                .expect("init broken repo");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink;
            let registries = Arc::new(RepositoryRegistry::with_event_sink(sink));
            let healthy_session = registries
                .open(&runner, healthy.clone())
                .await
                .expect("open healthy repo");
            let broken_session = registries
                .open(&runner, broken.clone())
                .await
                .expect("open broken repo");

            // Corrupt `HEAD` after opening so `symbolic-ref HEAD` fails for only `broken`.
            fs::write(broken.join(".git/HEAD"), "invalid-head\n").expect("corrupt HEAD");

            let targets = get_pull_targets_inner(&runner, &registries).await;
            assert_eq!(targets.len(), 2);
            let healthy_target = targets
                .iter()
                .find(|item| item.repository_id == healthy_session.id)
                .expect("healthy target present");
            assert_eq!(
                healthy_target.target,
                PullTarget::Available {
                    branch: "main".to_owned(),
                    upstream: "origin/main".to_owned(),
                }
            );
            let broken_target = targets
                .iter()
                .find(|item| item.repository_id == broken_session.id)
                .expect("broken target present");
            assert!(
                matches!(broken_target.target, PullTarget::Unavailable { .. }),
                "expected Unavailable variant, got {:?}",
                broken_target.target
            );
        });
    }

    fn install_blocking_pre_push_hook(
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
        let hook_path = hooks_dir.join("pre-push");
        let hook_script = format!(
            "#!/bin/sh
touch '{}'
i=0
while [ ! -f '{}' ] && [ \"$i\" -lt 500 ]; do
  sleep 0.01
  i=$((i + 1))
done
exit 0
",
            started_marker.display(),
            release_marker.display()
        );
        write_executable(&hook_path, &hook_script);
    }

    #[test]
    fn commit_delays_push_while_holding_operation_lock() {
        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let runner = isolated_git_runner(temp.path());
            let (_bare, _seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

            let started_marker = temp.path().join("push-commit-started");
            let release_marker = temp.path().join("push-commit-release");
            install_blocking_pre_commit_hook(&runner, &local, &started_marker, &release_marker);

            fs::write(local.join("staged.txt"), "s\n").expect("write staged");
            runner
                .run_git(&local, GitRunMode::Mutation, ["add", "staged.txt"])
                .expect("stage file");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let registries = Arc::new(RepositoryRegistry::with_event_sink(Arc::clone(&sink)));
            let session = registries
                .open(&runner, local.clone())
                .await
                .expect("open repo");

            let (cr, crep, csink, cid) = (
                Arc::clone(&runner),
                Arc::clone(&registries),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let commit_handle = tauri::async_runtime::spawn(async move {
                create_commit_inner(
                    &cr,
                    &crep,
                    &cid,
                    CommitRequest {
                        summary: "slow hook commit".to_owned(),
                        description: String::new(),
                        amend: false,
                        expected_head_hash: None,
                    },
                    &csink,
                )
                .await
            });

            wait_for_condition(Duration::from_secs(5), "commit hook started", || {
                started_marker.exists()
            });

            let (pr, prep, psink, pid) = (
                Arc::clone(&runner),
                Arc::clone(&registries),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let push_handle = tauri::async_runtime::spawn(async move {
                push_current_branch_inner(
                    &pr,
                    &prep,
                    &pid,
                    PushMode::Default {
                        expected_branch_identity: None,
                        expected_upstream_identity: None,
                        expected_remote_identity: None,
                    },
                    &psink,
                )
                .await
            });

            std::thread::sleep(Duration::from_millis(120));
            assert!(
                !test_sink.snapshot().iter().any(|ev| matches!(
                    ev,
                    RecordedSyncEvent::OpStarted(_, op) if op == "push"
                )),
                "push must wait while commit holds the operation lock"
            );

            fs::write(&release_marker, b"go").expect("release hook");
            commit_handle
                .await
                .expect("join commit")
                .expect("commit succeeds");
            let push_res = push_handle
                .await
                .expect("join push")
                .expect("push succeeds");
            assert_eq!(push_res.remote, "origin");
        });
    }

    #[test]
    fn push_delays_commit_and_auto_fetch_while_running() {
        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let runner = isolated_git_runner(temp.path());
            let (_bare, _seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

            git_commit(&runner, &local, "push.txt", "p\n", "commit to push");

            let push_started = temp.path().join("pre-push-started");
            let push_release = temp.path().join("pre-push-release");
            install_blocking_pre_push_hook(&runner, &local, &push_started, &push_release);

            fs::write(local.join("after-push.txt"), "a\n").expect("write file");
            runner
                .run_git(&local, GitRunMode::Mutation, ["add", "after-push.txt"])
                .expect("stage after-push.txt");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink.clone();
            let registries = Arc::new(RepositoryRegistry::with_event_sink_and_interval(
                Arc::clone(&sink),
                Duration::from_millis(80),
            ));
            let session = registries
                .open(&runner, local.clone())
                .await
                .expect("open repo");

            let (pr, prep, psink, pid) = (
                Arc::clone(&runner),
                Arc::clone(&registries),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let push_handle = tauri::async_runtime::spawn(async move {
                push_current_branch_inner(
                    &pr,
                    &prep,
                    &pid,
                    PushMode::Default {
                        expected_branch_identity: None,
                        expected_upstream_identity: None,
                        expected_remote_identity: None,
                    },
                    &psink,
                )
                .await
            });

            wait_for_condition(Duration::from_secs(5), "pre-push hook started", || {
                push_started.exists()
            });

            let (cr, crep, csink, cid) = (
                Arc::clone(&runner),
                Arc::clone(&registries),
                Arc::clone(&sink),
                session.id.clone(),
            );
            let commit_handle = tauri::async_runtime::spawn(async move {
                create_commit_inner(
                    &cr,
                    &crep,
                    &cid,
                    CommitRequest {
                        summary: "commit after push".to_owned(),
                        description: String::new(),
                        amend: false,
                        expected_head_hash: None,
                    },
                    &csink,
                )
                .await
            });

            std::thread::sleep(Duration::from_millis(160));
            let snap = test_sink.snapshot();
            assert!(
                !snap
                    .iter()
                    .any(|ev| matches!(ev, RecordedSyncEvent::OpStarted(_, op) if op == "commit"))
            );
            assert!(
                !snap.iter().any(|ev| matches!(
                    ev,
                    RecordedSyncEvent::AutoFetch(_, AutoFetchState::Running)
                ))
            );

            fs::write(&push_release, b"go").expect("release pre-push hook");
            push_handle
                .await
                .expect("join push")
                .expect("push succeeds");
            commit_handle
                .await
                .expect("join commit")
                .expect("commit succeeds");

            let final_snap = test_sink.snapshot();
            assert!(final_snap.contains(&RecordedSyncEvent::OpStarted(
                session.id.clone(),
                "push".to_owned()
            )));
            assert!(final_snap.contains(&RecordedSyncEvent::OpFinished(
                session.id.clone(),
                "push".to_owned(),
                true
            )));
        });
    }

    #[test]
    fn first_push_transitions_push_target_from_single_remote_to_upstream() {
        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let runner = isolated_git_runner(temp.path());
            let (_bare, _seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

            runner
                .run_git(&local, GitRunMode::Mutation, ["checkout", "-b", "feat/new"])
                .expect("create branch");
            git_commit(&runner, &local, "new.txt", "n\n", "new branch commit");

            let test_sink = Arc::new(SyncTestEventSink::default());
            let sink: Arc<dyn RepositoryEventSink> = test_sink;
            let registries = Arc::new(RepositoryRegistry::with_event_sink(Arc::clone(&sink)));
            let session = registries
                .open(&runner, local.clone())
                .await
                .expect("open repo");

            let before = get_push_target_inner(&runner, &registries, &session.id)
                .await
                .expect("get push target before");
            assert!(matches!(before, PushTarget::SingleRemote { .. }));

            let result = push_current_branch_inner(
                &runner,
                &registries,
                &session.id,
                PushMode::Default {
                    expected_branch_identity: None,
                    expected_upstream_identity: None,
                    expected_remote_identity: None,
                },
                &sink,
            )
            .await
            .expect("push succeeds");
            assert!(result.set_upstream);

            let after = get_push_target_inner(&runner, &registries, &session.id)
                .await
                .expect("get push target after");
            assert!(matches!(
                after,
                PushTarget::Upstream { ref upstream, .. } if upstream == "origin/feat/new"
            ));
        });
    }
}
