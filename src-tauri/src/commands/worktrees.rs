use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use ts_rs::TS;

use crate::commands::BackendState;
use crate::commands::tabs::{
    emit_active_operations_for_snapshot, emit_closed_repositories, open_repository_ids,
};
use crate::git::error::{CommandError, FailureClass};
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::git::worktrees::{WorktreeInfo, read_worktrees};
use crate::paradev::{self, ParadevWorkspace};
use crate::repositories::registry::{RepositoryId, RepositoryRegistry};
use crate::repositories::tabs::{SelectionSessionId, TabManager, TabsSnapshot};

/// Result of activating a worktree label (AC-052, AC-053, AC-054).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OpenWorktreeResult {
    #[serde(rename_all = "camelCase")]
    OpenedInParadev { workspace: ParadevWorkspace },
    #[serde(rename_all = "camelCase")]
    OpenedInCanopyTab { snapshot: TabsSnapshot },
    #[serde(rename_all = "camelCase")]
    Missing {
        name: String,
        path: String,
        reason: Option<String>,
    },
}

enum WorktreeTarget {
    Ready {
        resolved_path: PathBuf,
        common_dir: PathBuf,
    },
    Missing {
        name: String,
        path: String,
        reason: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorktreeDestination {
    Canopy,
    Paradev,
}

fn find_worktree_entry<'a>(
    worktrees: &'a [WorktreeInfo],
    requested_path: &Path,
) -> Option<&'a WorktreeInfo> {
    if let Some(exact) = worktrees.iter().find(|entry| {
        entry
            .path
            .as_deref()
            .is_some_and(|path| Path::new(path) == requested_path)
    }) {
        return Some(exact);
    }

    let canonical_target = fs::canonicalize(requested_path).ok()?;
    worktrees.iter().find(|entry| {
        entry.path.as_deref().is_some_and(|path| {
            fs::canonicalize(Path::new(path)).ok().as_deref() == Some(canonical_target.as_path())
        })
    })
}

fn folder_name_or_full(path: &str) -> String {
    Path::new(path).file_name().map_or_else(
        || path.to_owned(),
        |name| name.to_string_lossy().into_owned(),
    )
}

fn canonical_git_common_dir(
    runner: &ProcessRunner,
    caller_cwd: &Path,
    target_dir: &Path,
) -> Result<PathBuf, CommandError> {
    let output = runner.run_git_output(
        caller_cwd,
        GitRunMode::Read,
        [
            OsStr::new("-C"),
            target_dir.as_os_str(),
            OsStr::new("rev-parse"),
            OsStr::new("--git-common-dir"),
        ],
    )?;
    if !output.success {
        return Err(CommandError::from_git_failure(
            output.command,
            output.exit_code,
            &output.stdout,
            &output.stderr,
            FailureClass::Other,
        ));
    }
    let trimmed = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
    if trimmed.is_empty() {
        return Err(CommandError::internal(format!(
            "Git did not return a common directory for `{}`.",
            target_dir.display()
        )));
    }
    let raw_path = Path::new(OsStr::from_bytes(trimmed));
    let joined = if raw_path.is_absolute() {
        raw_path.to_path_buf()
    } else {
        target_dir.join(raw_path)
    };
    Ok(fs::canonicalize(&joined).unwrap_or(joined))
}

fn resolve_worktree_target(
    runner: &ProcessRunner,
    repo_path: &Path,
    requested_path: String,
) -> Result<WorktreeTarget, CommandError> {
    let worktrees = read_worktrees(runner, repo_path)?;
    let requested = Path::new(&requested_path);
    let Some(entry) = find_worktree_entry(&worktrees, requested) else {
        if !requested.is_dir() {
            return Ok(WorktreeTarget::Missing {
                name: folder_name_or_full(&requested_path),
                path: requested_path,
                reason: Some("Worktree folder no longer exists on disk.".to_owned()),
            });
        }
        return Err(CommandError::internal(format!(
            "Worktree `{requested_path}` is no longer registered in this repository."
        )));
    };

    let resolved_str = entry.path.clone().unwrap_or(requested_path);
    if entry.is_missing {
        return Ok(WorktreeTarget::Missing {
            name: entry.name.clone(),
            path: resolved_str,
            reason: entry.missing_reason.clone(),
        });
    }

    let Some(entry_path) = entry.path.as_deref() else {
        return Err(CommandError::internal(format!(
            "Worktree `{}` has no checkout path.",
            entry.name
        )));
    };

    let resolved_path = PathBuf::from(entry_path);
    if !resolved_path.is_dir() {
        return Ok(WorktreeTarget::Missing {
            name: entry.name.clone(),
            path: resolved_str,
            reason: Some("Worktree folder no longer exists on disk.".to_owned()),
        });
    }

    let source_common_dir = canonical_git_common_dir(runner, repo_path, repo_path)?;
    let target_common_dir = canonical_git_common_dir(runner, repo_path, &resolved_path)?;
    if target_common_dir != source_common_dir {
        return Err(CommandError::internal(format!(
            "Worktree folder `{resolved_str}` now belongs to a different git repository."
        )));
    }

    Ok(WorktreeTarget::Ready {
        resolved_path,
        common_dir: target_common_dir,
    })
}

pub(crate) async fn open_worktree_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    tabs: &Arc<TabManager>,
    repository_id: &RepositoryId,
    worktree_path: String,
    destination: WorktreeDestination,
    selection_session: Option<SelectionSessionId>,
) -> Result<OpenWorktreeResult, CommandError> {
    let runner_for_read = Arc::clone(runner);
    let target = repositories
        .run_read_operation(repository_id, move |repo_path| {
            resolve_worktree_target(&runner_for_read, &repo_path, worktree_path)
        })
        .await?;

    let (resolved_path, common_dir) = match target {
        WorktreeTarget::Missing { name, path, reason } => {
            return Ok(OpenWorktreeResult::Missing { name, path, reason });
        }
        WorktreeTarget::Ready {
            resolved_path,
            common_dir,
        } => (resolved_path, common_dir),
    };

    match destination {
        WorktreeDestination::Canopy => {
            let selection_session = selection_session.ok_or_else(|| {
                CommandError::internal("A worktree switch requires a window session.")
            })?;
            let snapshot = tabs
                .open_worktree(
                    runner,
                    repositories,
                    repository_id,
                    resolved_path,
                    common_dir,
                    selection_session,
                )
                .await?;
            Ok(OpenWorktreeResult::OpenedInCanopyTab { snapshot })
        }
        WorktreeDestination::Paradev => {
            let runner = Arc::clone(runner);
            repositories
                .run_read_operation(repository_id, move |repo_path| {
                    let workspace = paradev::lookup_workspace_for_worktree(
                        &runner,
                        &repo_path,
                        &resolved_path,
                    )?;
                    paradev::open_workspace(&runner, &repo_path, &workspace.id)?;
                    Ok(OpenWorktreeResult::OpenedInParadev { workspace })
                })
                .await
        }
    }
}

/// Opens a verified worktree at the requested destination (AC-052 to AC-054).
#[tauri::command]
pub(crate) async fn open_worktree(
    repository_id: RepositoryId,
    worktree_path: String,
    destination: WorktreeDestination,
    selection_session: Option<SelectionSessionId>,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<OpenWorktreeResult, CommandError> {
    let runner = state.runner().await?;
    let before_ids = open_repository_ids(&state);
    let result = open_worktree_inner(
        &runner,
        state.repositories(),
        state.tabs(),
        &repository_id,
        worktree_path,
        destination,
        selection_session,
    )
    .await?;

    if let OpenWorktreeResult::OpenedInCanopyTab { ref snapshot } = result {
        // The switch closes the replaced session, so the UI must drop its state.
        emit_closed_repositories(&app_handle, &state, &before_ids);
        emit_active_operations_for_snapshot(&app_handle, &state, snapshot);
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::graph::read_graph_snapshot;
    use crate::git::runner::GitRunMode;
    use crate::repositories::events::{
        OperationFinishedEvent, OperationStartedEvent, RepositoryChangedEvent, RepositoryEventSink,
    };
    use crate::repositories::tabs::TabEntry;
    use crate::shell_env::{ExecutableKind, PathSource, ResolvedExecutables, ShellEnv};
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;
    use tempfile::TempDir;

    struct SilentEventSink;

    impl RepositoryEventSink for SilentEventSink {
        fn emit_repository_changed(&self, _payload: &RepositoryChangedEvent) {}
        fn emit_operation_started(&self, _payload: &OperationStartedEvent) {}
        fn emit_operation_finished(&self, _payload: &OperationFinishedEvent) {}
    }

    fn detect_git_path() -> PathBuf {
        let env = ShellEnv::detect();
        env.executable(ExecutableKind::Git)
            .expect("git must be installed")
            .to_path_buf()
    }

    fn runner_with(git_path: PathBuf, paradev_path: Option<PathBuf>) -> Arc<ProcessRunner> {
        let env = ShellEnv::with_executables(
            OsString::from("/usr/bin:/bin"),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(git_path),
                gh: None,
                paradev: paradev_path,
            },
        );
        Arc::new(ProcessRunner::new(Arc::new(env)))
    }

    fn write_fake_paradev(dir: &Path, script_body: &str) -> PathBuf {
        let script_path = dir.join("fake-paradev");
        fs::write(&script_path, format!("#!/bin/sh\n{script_body}\n")).expect("write script");
        let mut perms = fs::metadata(&script_path)
            .expect("script metadata")
            .permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script_path, perms).expect("chmod +x");
        script_path
    }

    fn commit_file(runner: &ProcessRunner, dir: &Path, filename: &str, contents: &str, msg: &str) {
        fs::write(dir.join(filename), contents).expect("write file");
        runner
            .run_git(dir, GitRunMode::Mutation, ["add", filename])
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

    fn setup_multi_worktree_repo(
        temp: &TempDir,
        runner: &ProcessRunner,
    ) -> (PathBuf, PathBuf, PathBuf, PathBuf, String) {
        let primary_dir = temp.path().join("primary");
        fs::create_dir_all(&primary_dir).expect("create primary dir");
        runner
            .run_git(&primary_dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        commit_file(
            runner,
            &primary_dir,
            "README.md",
            "hello\n",
            "initial commit",
        );

        let branch_wt_dir = temp.path().join("wt-branch");
        let branch_wt_str =
            String::from_utf8_lossy(branch_wt_dir.as_os_str().as_bytes()).into_owned();
        runner
            .run_git(
                &primary_dir,
                GitRunMode::Mutation,
                ["worktree", "add", "-b", "feat/wt-branch", &branch_wt_str],
            )
            .expect("add branch worktree");

        let detached_wt_dir = temp.path().join("wt-detached");
        let detached_wt_str =
            String::from_utf8_lossy(detached_wt_dir.as_os_str().as_bytes()).into_owned();
        runner
            .run_git(
                &primary_dir,
                GitRunMode::Mutation,
                ["worktree", "add", "--detach", &detached_wt_str],
            )
            .expect("add detached worktree");
        commit_file(
            runner,
            &detached_wt_dir,
            "detached.txt",
            "detached\n",
            "detached worktree commit",
        );
        let detached_head_out = runner
            .run_git(&detached_wt_dir, GitRunMode::Read, ["rev-parse", "HEAD"])
            .expect("rev-parse detached HEAD");
        let detached_head = String::from_utf8_lossy(&detached_head_out.stdout)
            .trim()
            .to_owned();

        let missing_wt_dir = temp.path().join("wt-missing");
        let missing_wt_str =
            String::from_utf8_lossy(missing_wt_dir.as_os_str().as_bytes()).into_owned();
        runner
            .run_git(
                &primary_dir,
                GitRunMode::Mutation,
                ["worktree", "add", "-b", "feat/wt-missing", &missing_wt_str],
            )
            .expect("add missing worktree");
        fs::remove_dir_all(&missing_wt_dir).expect("delete missing worktree dir");

        (
            fs::canonicalize(&primary_dir).expect("canonical primary"),
            fs::canonicalize(&branch_wt_dir).expect("canonical branch wt"),
            fs::canonicalize(&detached_wt_dir).expect("canonical detached wt"),
            missing_wt_dir,
            detached_head,
        )
    }

    struct MultiWorktreeFixture {
        temp: TempDir,
        git_path: PathBuf,
        base_runner: Arc<ProcessRunner>,
        repositories: Arc<RepositoryRegistry>,
        tabs: Arc<TabManager>,
        primary_repo_id: RepositoryId,
        primary_tab_id: crate::repositories::tabs::TabId,
        branch_wt_str: String,
        detached_wt_str: String,
        missing_wt_str: String,
        detached_head: String,
    }

    impl MultiWorktreeFixture {
        async fn new() -> Self {
            Self::restoring(false).await
        }

        /// "+" keeps one tab per repository (AC-118): only restored tabs can show
        /// the primary and detached worktrees side by side.
        async fn with_detached_tab() -> Self {
            Self::restoring(true).await
        }

        async fn restoring(detached_tab: bool) -> Self {
            let temp = TempDir::new().expect("temp dir");
            let git_path = detect_git_path();
            let base_runner = runner_with(git_path.clone(), None);
            let (primary_dir, branch_wt_dir, detached_wt_dir, missing_wt_dir, detached_head) =
                setup_multi_worktree_repo(&temp, &base_runner);

            let mut saved_tabs = vec![&primary_dir];
            if detached_tab {
                saved_tabs.push(&detached_wt_dir);
            }
            let tabs_file = temp.path().join("tabs.json");
            fs::write(
                &tabs_file,
                serde_json::json!({ "tabs": saved_tabs, "activeTab": primary_dir }).to_string(),
            )
            .expect("write saved tabs");

            let repositories = Arc::new(RepositoryRegistry::new());
            let tabs = Arc::new(TabManager::with_persistence_path(tabs_file));
            let initial_tabs = tabs
                .restore(&base_runner, &repositories)
                .await
                .expect("restore primary tab");
            let TabEntry::Open { repository, .. } = &initial_tabs.tabs[0] else {
                unreachable!("expected open primary tab");
            };
            let primary_repo_id = repository.id.clone();
            let primary_tab_id = initial_tabs.active_tab_id.expect("primary tab id");

            Self {
                temp,
                git_path,
                base_runner,
                repositories,
                tabs,
                primary_repo_id,
                primary_tab_id,
                branch_wt_str: String::from_utf8_lossy(branch_wt_dir.as_os_str().as_bytes())
                    .into_owned(),
                detached_wt_str: String::from_utf8_lossy(detached_wt_dir.as_os_str().as_bytes())
                    .into_owned(),
                missing_wt_str: String::from_utf8_lossy(missing_wt_dir.as_os_str().as_bytes())
                    .into_owned(),
                detached_head,
            }
        }

        fn temp_dir(&self) -> &Path {
            self.temp.path()
        }

        async fn select_detached_tab(&self) -> TabsSnapshot {
            let restored = self
                .tabs
                .restore(&self.base_runner, &self.repositories)
                .await
                .expect("tabs");
            let TabEntry::Open { id, .. } = &restored.tabs[1] else {
                unreachable!("expected open detached tab");
            };
            self.tabs
                .set_active(id, None, None)
                .await
                .expect("select detached")
        }

        fn common_dir(&self) -> PathBuf {
            self.base_runner
                .resolve_working_copy_paths(Path::new(&self.branch_wt_str))
                .expect("paths")
                .1
        }
    }

    #[test]
    fn snapshot_reports_branch_detached_and_missing_worktrees() {
        tauri::async_runtime::block_on(async {
            let fx = MultiWorktreeFixture::new().await;
            let snapshot = fx
                .repositories
                .run_read_operation(&fx.primary_repo_id, {
                    let runner = Arc::clone(&fx.base_runner);
                    move |repo_path| read_graph_snapshot(&runner, &repo_path, None)
                })
                .await
                .expect("read snapshot");

            assert_eq!(snapshot.worktrees.len(), 4);
            assert!(
                snapshot
                    .worktrees
                    .iter()
                    .any(|wt| wt.is_current && wt.branch.as_deref() == Some("main"))
            );
            assert!(snapshot.worktrees.iter().any(|wt| !wt.is_current
                && wt.branch.as_deref() == Some("feat/wt-branch")
                && !wt.is_missing));
            assert!(snapshot.worktrees.iter().any(|wt| !wt.is_current
                && wt.is_detached
                && wt.head.as_deref() == Some(fx.detached_head.as_str())));
            assert!(
                snapshot
                    .worktrees
                    .iter()
                    .any(|wt| !wt.is_current && wt.is_missing && wt.name == "wt-missing")
            );
            assert!(
                snapshot
                    .history
                    .commits
                    .iter()
                    .any(|c| c.hash == fx.detached_head)
            );
        });
    }

    #[test]
    fn matching_paradev_workspace_opens_without_changing_tabs_and_missing_opens_nothing() {
        tauri::async_runtime::block_on(async {
            let fx = MultiWorktreeFixture::new().await;
            let paradev_log = fx.temp_dir().join("paradev-open.log");
            let log_display = paradev_log.display();
            let branch_wt_str = &fx.branch_wt_str;
            let match_script = format!(
                r#"printf '%s\n' "$*" >> '{log_display}'
if [ "$1" = "ws" ] && [ "$2" = "list" ]; then
  printf '[{{"id":"ws-branch","worktreePath":"{branch_wt_str}","branch":"feat/wt-branch","url":"paradev://v2-workspace/ws-branch"}}]\n'
  exit 0
fi
if [ "$1" = "ws" ] && [ "$2" = "open" ] && [ "$3" = "ws-branch" ] && [ "$4" = "--local" ]; then
  exit 0
fi
exit 1"#
            );
            let match_runner = runner_with(
                fx.git_path.clone(),
                Some(write_fake_paradev(fx.temp_dir(), &match_script)),
            );
            let matched = open_worktree_inner(
                &match_runner,
                &fx.repositories,
                &fx.tabs,
                &fx.primary_repo_id,
                fx.branch_wt_str.clone(),
                WorktreeDestination::Paradev,
                None,
            )
            .await
            .expect("open in paradev");
            assert!(matches!(
                matched,
                OpenWorktreeResult::OpenedInParadev { ref workspace } if workspace.id == "ws-branch"
            ));
            assert_eq!(fx.repositories.list().len(), 1);
            assert_eq!(
                fs::read_to_string(&paradev_log).expect("read log"),
                "ws list --local --json\nws open ws-branch --local\n"
            );

            let missing_guard_log = fx.temp_dir().join("paradev-missing-guard.log");
            let guard_script = format!(
                "printf '%s\\n' \"$*\" >> '{}'\nexit 0",
                missing_guard_log.display()
            );
            let guard_runner = runner_with(
                fx.git_path.clone(),
                Some(write_fake_paradev(fx.temp_dir(), &guard_script)),
            );
            let missing_res = open_worktree_inner(
                &guard_runner,
                &fx.repositories,
                &fx.tabs,
                &fx.primary_repo_id,
                fx.missing_wt_str.clone(),
                WorktreeDestination::Paradev,
                None,
            )
            .await
            .expect("missing worktree result");
            assert!(matches!(
                missing_res,
                OpenWorktreeResult::Missing { ref name, .. } if name == "wt-missing"
            ));
            assert!(!missing_guard_log.exists());
            assert_eq!(fx.repositories.list().len(), 1);
        });
    }

    #[test]
    fn switching_worktrees_reuses_the_tab_and_never_invokes_paradev() {
        tauri::async_runtime::block_on(async {
            let fx = MultiWorktreeFixture::new().await;
            let primary = fx
                .repositories
                .path_for(&fx.primary_repo_id)
                .expect("primary");
            fs::write(primary.join("draft.txt"), "unsaved work").expect("draft");
            let log = fx.temp_dir().join("paradev.log");
            let runner = runner_with(
                fx.git_path.clone(),
                Some(write_fake_paradev(
                    fx.temp_dir(),
                    &format!("touch '{}'; exit 1", log.display()),
                )),
            );
            let result = open_worktree_inner(
                &runner,
                &fx.repositories,
                &fx.tabs,
                &fx.primary_repo_id,
                fx.branch_wt_str.clone(),
                WorktreeDestination::Canopy,
                Some(fx.tabs.current_selection_session()),
            )
            .await
            .expect("switch to branch worktree");
            let OpenWorktreeResult::OpenedInCanopyTab { snapshot } = result else {
                unreachable!("expected an in-place switch");
            };
            assert_eq!(snapshot.active_tab_id.as_ref(), Some(&fx.primary_tab_id));
            let [TabEntry::Open { id, repository }] = snapshot.tabs.as_slice() else {
                unreachable!("expected one open tab");
            };
            assert_eq!(id, &fx.primary_tab_id);
            assert_eq!(
                fx.repositories.path_for(&repository.id).expect("path"),
                Path::new(&fx.branch_wt_str)
            );
            assert!(fx.repositories.path_for(&fx.primary_repo_id).is_err());
            assert_eq!(fx.repositories.list().len(), 1);
            let back = open_worktree_inner(
                &runner,
                &fx.repositories,
                &fx.tabs,
                &repository.id,
                primary.to_string_lossy().into_owned(),
                WorktreeDestination::Canopy,
                Some(fx.tabs.current_selection_session()),
            )
            .await
            .expect("return to primary worktree");
            assert!(
                matches!(back, OpenWorktreeResult::OpenedInCanopyTab { snapshot } if snapshot.active_tab_id == Some(fx.primary_tab_id) && snapshot.tabs.len() == 1)
            );
            assert_eq!(
                fs::read_to_string(primary.join("draft.txt")).expect("draft"),
                "unsaved work"
            );
            assert!(!log.exists());
        });
    }

    #[test]
    fn a_target_that_changed_repository_since_lookup_keeps_the_source_tab() {
        tauri::async_runtime::block_on(async {
            let fx = MultiWorktreeFixture::new().await;
            let refused = fx
                .tabs
                .open_worktree(
                    &fx.base_runner,
                    &fx.repositories,
                    &fx.primary_repo_id,
                    PathBuf::from(&fx.branch_wt_str),
                    fx.temp_dir().join("elsewhere.git"),
                    fx.tabs.current_selection_session(),
                )
                .await
                .expect_err("identity changed");
            assert!(refused.message.contains("different git repository"));
            assert_eq!(fx.repositories.list().len(), 1);
            assert_eq!(fx.repositories.list()[0].id, fx.primary_repo_id);
        });
    }

    #[test]
    fn reloaded_window_keeps_the_source_tab_when_an_older_request_arrives() {
        tauri::async_runtime::block_on(async {
            let fx = MultiWorktreeFixture::new().await;
            let previous = fx.tabs.current_selection_session();
            fx.tabs.advance_selection_session();
            let result = open_worktree_inner(
                &fx.base_runner,
                &fx.repositories,
                &fx.tabs,
                &fx.primary_repo_id,
                fx.branch_wt_str,
                WorktreeDestination::Canopy,
                Some(previous),
            )
            .await;
            assert!(result.is_err());
            assert_eq!(fx.repositories.list()[0].id, fx.primary_repo_id);
        });
    }

    #[test]
    fn switching_requires_the_original_active_tab_and_reuses_an_open_target() {
        tauri::async_runtime::block_on(async {
            let fx = MultiWorktreeFixture::with_detached_tab().await;
            let other = fx.select_detached_tab().await;
            let stale = fx
                .tabs
                .open_worktree(
                    &fx.base_runner,
                    &fx.repositories,
                    &fx.primary_repo_id,
                    PathBuf::from(&fx.branch_wt_str),
                    fx.common_dir(),
                    fx.tabs.current_selection_session(),
                )
                .await;
            assert!(stale.is_err());
            fx.tabs
                .set_active(&fx.primary_tab_id, None, None)
                .await
                .expect("select primary");
            let snapshot = fx
                .tabs
                .open_worktree(
                    &fx.base_runner,
                    &fx.repositories,
                    &fx.primary_repo_id,
                    PathBuf::from(&fx.detached_wt_str),
                    fx.common_dir(),
                    fx.tabs.current_selection_session(),
                )
                .await
                .expect("focus detached");
            assert_eq!(snapshot.active_tab_id, other.active_tab_id);
            assert_eq!(snapshot.tabs, other.tabs);
        });
    }

    #[test]
    fn a_running_operation_keeps_its_tab_but_still_allows_focusing_an_open_worktree() {
        tauri::async_runtime::block_on(async {
            let fx = MultiWorktreeFixture::with_detached_tab().await;
            let detached = fx.select_detached_tab().await;
            fx.tabs
                .set_active(&fx.primary_tab_id, None, None)
                .await
                .expect("select primary");

            let (started, wait_started) = std::sync::mpsc::channel();
            let (release, wait_release) = std::sync::mpsc::channel::<()>();
            let (repositories, id) = (Arc::clone(&fx.repositories), fx.primary_repo_id.clone());
            let sink: Arc<dyn RepositoryEventSink> = Arc::new(SilentEventSink);
            let push = tauri::async_runtime::spawn(async move {
                repositories
                    .run_mutating_operation(&id, "push", &sink, move |_| {
                        started.send(()).expect("announce start");
                        wait_release.recv().expect("wait for release");
                        Ok(())
                    })
                    .await
            });
            wait_started.recv().expect("push started");

            let switch = |path: &str| {
                fx.tabs.open_worktree(
                    &fx.base_runner,
                    &fx.repositories,
                    &fx.primary_repo_id,
                    PathBuf::from(path),
                    fx.common_dir(),
                    fx.tabs.current_selection_session(),
                )
            };
            let refused = switch(&fx.branch_wt_str)
                .await
                .expect_err("push is running");
            assert!(refused.message.contains("while push is running"));
            assert!(fx.repositories.path_for(&fx.primary_repo_id).is_ok());
            let focused = switch(&fx.detached_wt_str).await.expect("focus detached");
            assert_eq!(focused.active_tab_id, detached.active_tab_id);

            release.send(()).expect("release push");
            push.await.expect("join push").expect("push succeeds");
        });
    }

    #[test]
    fn unavailable_paradev_never_switches_worktrees() {
        tauri::async_runtime::block_on(async {
            let fx = MultiWorktreeFixture::new().await;
            for (script, message) in [
                (None, "not installed"),
                (Some("printf '[]'".to_owned()), "No Paradev workspace"),
                (Some("echo offline >&2; exit 7".to_owned()), "offline"),
                (
                    Some(format!(
                        r#"if [ "$2" = "list" ]; then
  printf '[{{"id":"ws-branch","worktreePath":"{}"}}]'
  exit 0
fi
echo "failed to focus Paradev window" >&2
exit 9"#,
                        fx.branch_wt_str
                    )),
                    "failed to focus Paradev window",
                ),
            ] {
                let runner = runner_with(
                    fx.git_path.clone(),
                    script.map(|body| write_fake_paradev(fx.temp_dir(), &body)),
                );
                let error = open_worktree_inner(
                    &runner,
                    &fx.repositories,
                    &fx.tabs,
                    &fx.primary_repo_id,
                    fx.branch_wt_str.clone(),
                    WorktreeDestination::Paradev,
                    None,
                )
                .await
                .expect_err("cannot open in Paradev");
                assert!(error.message.contains(message), "{}", error.message);
                assert_eq!(fx.repositories.list().len(), 1);
                assert!(fx.repositories.path_for(&fx.primary_repo_id).is_ok());
            }
        });
    }

    #[test]
    fn rejects_worktree_path_replaced_by_unrelated_repository() {
        tauri::async_runtime::block_on(async {
            let fx = MultiWorktreeFixture::new().await;
            let replaced_dir = PathBuf::from(&fx.branch_wt_str);
            fs::remove_dir_all(&replaced_dir).expect("remove original worktree dir");
            fs::create_dir_all(&replaced_dir).expect("create unrelated repo dir");
            fx.base_runner
                .run_git(&replaced_dir, GitRunMode::Mutation, ["init", "-b", "other"])
                .expect("init unrelated repo");
            commit_file(
                &fx.base_runner,
                &replaced_dir,
                "other.txt",
                "x\n",
                "other commit",
            );

            let err = open_worktree_inner(
                &fx.base_runner,
                &fx.repositories,
                &fx.tabs,
                &fx.primary_repo_id,
                fx.branch_wt_str.clone(),
                WorktreeDestination::Canopy,
                Some(fx.tabs.current_selection_session()),
            )
            .await
            .expect_err("replaced worktree must return repository mismatch error");

            assert!(
                err.message
                    .contains("belongs to a different git repository"),
                "unexpected error: {}",
                err.message
            );
            assert_eq!(fx.repositories.list().len(), 1);

            // Replacing .git with a broken/non-repo .git entry preserves Git's error instead of claiming Missing.
            fs::remove_dir_all(replaced_dir.join(".git")).expect("remove unrelated .git");
            fs::create_dir_all(replaced_dir.join(".git")).expect("create empty .git dir");
            let non_git_err = open_worktree_inner(
                &fx.base_runner,
                &fx.repositories,
                &fx.tabs,
                &fx.primary_repo_id,
                fx.branch_wt_str.clone(),
                WorktreeDestination::Canopy,
                Some(fx.tabs.current_selection_session()),
            )
            .await
            .expect_err("non-git replacement must preserve git failure");
            assert!(non_git_err.exit_code.is_some());
            assert_eq!(fx.repositories.list().len(), 1);
        });
    }
}
