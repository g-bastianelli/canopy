use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::async_runtime::spawn_blocking;
use tauri::{AppHandle, State};
use ts_rs::TS;

use crate::commands::BackendState;
use crate::commands::tabs::emit_active_operations_for_snapshot;
use crate::git::error::{CommandError, FailureClass};
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::git::worktrees::{WorktreeInfo, read_worktrees};
use crate::paradev::{self, ParadevWorkspace, WorkspaceLookupOutcome};
use crate::repositories::registry::{RepositoryId, RepositoryRegistry};
use crate::repositories::tabs::{TabManager, TabsSnapshot};

/// Result of activating a worktree label (AC-052, AC-053, AC-054).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OpenWorktreeResult {
    #[serde(rename_all = "camelCase")]
    OpenedInParadev { workspace: ParadevWorkspace },
    #[serde(rename_all = "camelCase")]
    OpenedInCanopyTab {
        snapshot: TabsSnapshot,
        paradev_error: Option<CommandError>,
    },
    #[serde(rename_all = "camelCase")]
    Missing {
        name: String,
        path: String,
        reason: Option<String>,
    },
}

enum WorktreeTarget {
    Ready {
        repo_path: PathBuf,
        resolved_path: PathBuf,
    },
    Missing {
        name: String,
        path: String,
        reason: Option<String>,
    },
}

enum ParadevAttempt {
    Opened(ParadevWorkspace),
    Fallback(Option<CommandError>),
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
    repo_path: PathBuf,
    requested_path: String,
) -> Result<WorktreeTarget, CommandError> {
    let worktrees = read_worktrees(runner, &repo_path)?;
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

    let source_common_dir = canonical_git_common_dir(runner, &repo_path, &repo_path)?;
    let target_common_dir = canonical_git_common_dir(runner, &repo_path, &resolved_path)?;
    if target_common_dir != source_common_dir {
        return Err(CommandError::internal(format!(
            "Worktree folder `{resolved_str}` now belongs to a different git repository."
        )));
    }

    Ok(WorktreeTarget::Ready {
        repo_path,
        resolved_path,
    })
}

pub(crate) async fn open_worktree_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    tabs: &Arc<TabManager>,
    repository_id: &RepositoryId,
    worktree_path: String,
) -> Result<OpenWorktreeResult, CommandError> {
    let runner_for_read = Arc::clone(runner);
    let target = repositories
        .run_read_operation(repository_id, move |repo_path| {
            resolve_worktree_target(&runner_for_read, repo_path, worktree_path)
        })
        .await?;

    let (repo_path, resolved_path) = match target {
        WorktreeTarget::Missing { name, path, reason } => {
            return Ok(OpenWorktreeResult::Missing { name, path, reason });
        }
        WorktreeTarget::Ready {
            repo_path,
            resolved_path,
        } => (repo_path, resolved_path),
    };

    let runner_for_paradev = Arc::clone(runner);
    let path_for_paradev = resolved_path.clone();
    let paradev_attempt = spawn_blocking(move || {
        match paradev::lookup_workspace_for_worktree(
            &runner_for_paradev,
            &repo_path,
            &path_for_paradev,
        ) {
            WorkspaceLookupOutcome::Matched(workspace) => {
                match paradev::open_workspace(&runner_for_paradev, &repo_path, &workspace.id) {
                    Ok(()) => ParadevAttempt::Opened(workspace),
                    Err(error) => ParadevAttempt::Fallback(Some(error)),
                }
            }
            WorkspaceLookupOutcome::NotFound | WorkspaceLookupOutcome::NotInstalled => {
                ParadevAttempt::Fallback(None)
            }
            WorkspaceLookupOutcome::Failed(error) => ParadevAttempt::Fallback(Some(error)),
        }
    })
    .await
    .map_err(|error| CommandError::internal(format!("Backend worker failed: {error}")))?;

    let paradev_error = match paradev_attempt {
        ParadevAttempt::Opened(workspace) => {
            return Ok(OpenWorktreeResult::OpenedInParadev { workspace });
        }
        ParadevAttempt::Fallback(error) => error,
    };

    match tabs.open(runner, repositories, resolved_path).await {
        Ok(snapshot) => Ok(OpenWorktreeResult::OpenedInCanopyTab {
            snapshot,
            paradev_error,
        }),
        Err(mut tab_error) => {
            if let Some(paradev_err) = paradev_error {
                tab_error.message = format!(
                    "{}; fallback to Canopy tab also failed: {}",
                    paradev_err.message, tab_error.message
                );
            }
            Err(tab_error)
        }
    }
}

/// Opens a worktree in its matching Paradev workspace, or falls back to opening
/// or focusing its working copy in a Canopy tab (AC-052, AC-053, AC-054).
#[tauri::command]
pub(crate) async fn open_worktree(
    repository_id: RepositoryId,
    worktree_path: String,
    app_handle: AppHandle,
    state: State<'_, BackendState>,
) -> Result<OpenWorktreeResult, CommandError> {
    let runner = state.runner().await?;
    let result = open_worktree_inner(
        &runner,
        state.repositories(),
        state.tabs(),
        &repository_id,
        worktree_path,
    )
    .await?;

    if let OpenWorktreeResult::OpenedInCanopyTab { ref snapshot, .. } = result {
        emit_active_operations_for_snapshot(&app_handle, &state, snapshot);
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::graph::read_graph_snapshot;
    use crate::git::runner::GitRunMode;
    use crate::repositories::tabs::TabEntry;
    use crate::shell_env::{ExecutableKind, PathSource, ResolvedExecutables, ShellEnv};
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;
    use tempfile::TempDir;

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
            let temp = TempDir::new().expect("temp dir");
            let git_path = detect_git_path();
            let base_runner = runner_with(git_path.clone(), None);
            let (primary_dir, branch_wt_dir, detached_wt_dir, missing_wt_dir, detached_head) =
                setup_multi_worktree_repo(&temp, &base_runner);

            let repositories = Arc::new(RepositoryRegistry::new());
            let tabs = Arc::new(TabManager::new());
            let initial_tabs = tabs
                .open(&base_runner, &repositories, primary_dir)
                .await
                .expect("open primary tab");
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
    }

    fn expect_canopy_tab(result: OpenWorktreeResult) -> (TabsSnapshot, Option<CommandError>) {
        let OpenWorktreeResult::OpenedInCanopyTab {
            snapshot,
            paradev_error,
        } = result
        else {
            unreachable!("expected OpenedInCanopyTab, got {result:?}");
        };
        (snapshot, paradev_error)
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
    fn fallback_opens_and_focuses_canopy_tab_and_surfaces_paradev_failures() {
        tauri::async_runtime::block_on(async {
            let fx = MultiWorktreeFixture::new().await;

            // 1. No Paradev match opens a new Canopy tab; absent Paradev focuses it.
            let no_match_runner = runner_with(
                fx.git_path.clone(),
                Some(write_fake_paradev(fx.temp_dir(), r"printf '[]\n'")),
            );
            let (snapshot_open, err_open) = expect_canopy_tab(
                open_worktree_inner(
                    &no_match_runner,
                    &fx.repositories,
                    &fx.tabs,
                    &fx.primary_repo_id,
                    fx.detached_wt_str.clone(),
                )
                .await
                .expect("fallback open tab"),
            );
            assert_eq!(err_open, None);
            assert_eq!(snapshot_open.tabs.len(), 2);
            let detached_tab_id = snapshot_open.active_tab_id.expect("active tab");

            fx.tabs
                .set_active(&fx.primary_tab_id, None, None)
                .await
                .expect("focus primary tab");
            let (snapshot_focus, err_focus) = expect_canopy_tab(
                open_worktree_inner(
                    &fx.base_runner,
                    &fx.repositories,
                    &fx.tabs,
                    &fx.primary_repo_id,
                    fx.detached_wt_str.clone(),
                )
                .await
                .expect("focus existing tab without paradev"),
            );
            assert_eq!(err_focus, None);
            assert_eq!(snapshot_focus.tabs.len(), 2);
            assert_eq!(
                snapshot_focus.active_tab_id.as_ref(),
                Some(&detached_tab_id)
            );

            // 2. Failing `ws list` falls back to Canopy tab AND preserves paradev error.
            let fail_list_runner = runner_with(
                fx.git_path.clone(),
                Some(write_fake_paradev(
                    fx.temp_dir(),
                    r#"echo "paradev socket offline" >&2; exit 7"#,
                )),
            );
            let (snapshot_fail_list, err_fail_list) = expect_canopy_tab(
                open_worktree_inner(
                    &fail_list_runner,
                    &fx.repositories,
                    &fx.tabs,
                    &fx.primary_repo_id,
                    fx.branch_wt_str.clone(),
                )
                .await
                .expect("fallback on ws list failure"),
            );
            assert_eq!(snapshot_fail_list.tabs.len(), 3);
            assert!(
                err_fail_list
                    .expect("paradev error must be surfaced")
                    .message
                    .contains("paradev socket offline")
            );

            // 3. Failing `ws open` falls back to Canopy tab AND preserves paradev error.
            let branch_wt_str = &fx.branch_wt_str;
            let fail_open_script = format!(
                r#"if [ "$1" = "ws" ] && [ "$2" = "list" ]; then
  printf '[{{"id":"ws-branch","worktreePath":"{branch_wt_str}","branch":"feat/wt-branch"}}]\n'
  exit 0
fi
echo "failed to focus Paradev window" >&2
exit 9"#
            );
            let fail_open_runner = runner_with(
                fx.git_path.clone(),
                Some(write_fake_paradev(fx.temp_dir(), &fail_open_script)),
            );
            let (snapshot_fail_open, err_fail_open) = expect_canopy_tab(
                open_worktree_inner(
                    &fail_open_runner,
                    &fx.repositories,
                    &fx.tabs,
                    &fx.primary_repo_id,
                    fx.branch_wt_str.clone(),
                )
                .await
                .expect("fallback on ws open failure"),
            );
            assert_eq!(snapshot_fail_open.tabs.len(), 3);
            assert!(
                err_fail_open
                    .expect("paradev open error must be surfaced")
                    .message
                    .contains("failed to focus Paradev window")
            );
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
            )
            .await
            .expect_err("non-git replacement must preserve git failure");
            assert!(non_git_err.exit_code.is_some());
            assert_eq!(fx.repositories.list().len(), 1);
        });
    }
}
