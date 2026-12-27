use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::runner::ProcessRunner;
use crate::shell_env::ExecutableKind;

/// Local Paradev workspace entry parsed from `paradev ws list --local --json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ParadevWorkspace {
    pub id: String,
    pub worktree_path: String,
    pub branch: Option<String>,
    pub url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawParadevWorkspace {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    worktree_path: Option<String>,
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    archived_at: Option<String>,
}

/// Parses JSON output from `paradev ws list --local --json`, ignoring archived
/// entries and entries missing an `id` or `worktreePath`.
pub(crate) fn parse_workspaces_json(bytes: &[u8]) -> Result<Vec<ParadevWorkspace>, CommandError> {
    workspaces_from_json(bytes, "paradev ws list --local --json", false)
}

fn workspaces_from_json(
    bytes: &[u8],
    command: &str,
    include_archived: bool,
) -> Result<Vec<ParadevWorkspace>, CommandError> {
    let raw_entries: Vec<RawParadevWorkspace> = serde_json::from_slice(bytes).map_err(|error| {
        let trimmed = String::from_utf8_lossy(bytes).trim().to_owned();
        CommandError {
            message: format!("Failed to parse `{command}` output: {error}"),
            output: trimmed,
            command: Some(command.to_owned()),
            exit_code: None,
            failure_class: crate::git::error::FailureClass::Other,
        }
    })?;

    let mut workspaces = Vec::with_capacity(raw_entries.len());
    for entry in raw_entries {
        if !include_archived
            && entry
                .archived_at
                .as_deref()
                .is_some_and(|archived| !archived.trim().is_empty())
        {
            continue;
        }
        let Some(id) = entry.id.filter(|value| !value.trim().is_empty()) else {
            continue;
        };
        let Some(worktree_path) = entry.worktree_path.filter(|value| !value.is_empty()) else {
            continue;
        };
        workspaces.push(ParadevWorkspace {
            id,
            worktree_path,
            branch: entry.branch.filter(|value| !value.is_empty()),
            url: entry.url.filter(|value| !value.is_empty()),
        });
    }

    Ok(workspaces)
}

/// Matches a git worktree path against local Paradev workspaces, comparing
/// path components first and falling back to canonicalized paths for symlinks.
#[must_use]
pub(crate) fn find_matching_workspace(
    workspaces: &[ParadevWorkspace],
    worktree_path: &Path,
) -> Option<ParadevWorkspace> {
    if let Some(exact) = workspaces
        .iter()
        .find(|workspace| Path::new(&workspace.worktree_path) == worktree_path)
    {
        return Some(exact.clone());
    }

    let canonical_target = fs::canonicalize(worktree_path).ok()?;
    workspaces
        .iter()
        .find(|workspace| {
            fs::canonicalize(Path::new(&workspace.worktree_path))
                .ok()
                .as_deref()
                == Some(canonical_target.as_path())
        })
        .cloned()
}

/// Lists local Paradev workspaces by running `paradev ws list --local --json`.
pub(crate) fn list_local_workspaces(
    runner: &ProcessRunner,
    cwd: &Path,
) -> Result<Vec<ParadevWorkspace>, CommandError> {
    let output = runner.run_paradev(cwd, ["ws", "list", "--local", "--json"])?;
    parse_workspaces_json(&output.stdout)
}

/// Finds the local Paradev workspace matching `worktree_path`: `None` when
/// `paradev` is not installed or knows no such workspace, an error when the
/// lookup itself fails.
pub(crate) fn find_workspace_for_worktree(
    runner: &ProcessRunner,
    cwd: &Path,
    worktree_path: &Path,
) -> Result<Option<ParadevWorkspace>, CommandError> {
    if runner
        .shell_env()
        .executable(ExecutableKind::Paradev)
        .is_none()
    {
        return Ok(None);
    }
    let workspaces = list_local_workspaces(runner, cwd)?;
    Ok(find_matching_workspace(&workspaces, worktree_path))
}

/// Like [`find_workspace_for_worktree`], among archived workspaces: Paradev keeps
/// their folder and branch until its retention deletes them.
pub(crate) fn find_archived_workspace_for_worktree(
    runner: &ProcessRunner,
    cwd: &Path,
    worktree_path: &Path,
) -> Result<Option<ParadevWorkspace>, CommandError> {
    if runner
        .shell_env()
        .executable(ExecutableKind::Paradev)
        .is_none()
    {
        return Ok(None);
    }
    let output = runner.run_paradev(cwd, ["ws", "list", "--local", "--archived", "--json"])?;
    let workspaces = workspaces_from_json(
        &output.stdout,
        "paradev ws list --local --archived --json",
        true,
    )?;
    Ok(find_matching_workspace(&workspaces, worktree_path))
}

/// Looks up the local Paradev workspace matching `worktree_path`. The error says
/// whether `paradev` is missing, failed, or knows no such workspace.
pub(crate) fn lookup_workspace_for_worktree(
    runner: &ProcessRunner,
    cwd: &Path,
    worktree_path: &Path,
) -> Result<ParadevWorkspace, CommandError> {
    if runner
        .shell_env()
        .executable(ExecutableKind::Paradev)
        .is_none()
    {
        return Err(CommandError::internal("Paradev is not installed."));
    }
    find_workspace_for_worktree(runner, cwd, worktree_path)?.ok_or_else(|| {
        CommandError::internal(format!(
            "No Paradev workspace matches {}.",
            worktree_path.display()
        ))
    })
}

fn validate_workspace_id(workspace_id: &str) -> Result<(), CommandError> {
    if workspace_id.trim().is_empty() || workspace_id.starts_with('-') {
        return Err(CommandError::internal(format!(
            "Invalid Paradev workspace identifier `{workspace_id}`."
        )));
    }
    Ok(())
}

/// Opens a local Paradev workspace by ID using `paradev ws open <id> --local`.
pub(crate) fn open_workspace(
    runner: &ProcessRunner,
    cwd: &Path,
    workspace_id: &str,
) -> Result<(), CommandError> {
    validate_workspace_id(workspace_id)?;
    runner.run_paradev(cwd, ["ws", "open", workspace_id, "--local"])?;
    Ok(())
}

#[derive(Debug, Deserialize)]
struct DeleteWorkspacesOutput {
    #[serde(default)]
    deleted: Vec<String>,
}

/// Deletes a local Paradev workspace with `paradev ws delete <id> --local --json`.
/// Its worktree folder is removed with any uncommitted changes; its branch stays.
/// Succeeds only when the JSON lists the id under `deleted`.
pub(crate) fn delete_workspace(
    runner: &ProcessRunner,
    cwd: &Path,
    workspace_id: &str,
) -> Result<(), CommandError> {
    validate_workspace_id(workspace_id)?;
    // The JSON decides, whatever the exit code: a deleted workspace can come with warnings.
    let output =
        runner.run_paradev_output(cwd, ["ws", "delete", workspace_id, "--local", "--json"])?;
    if lists_deleted(&output.stdout, workspace_id) {
        return Ok(());
    }
    let failure = CommandError::from_process_failure(
        "paradev",
        output.command,
        output.exit_code,
        &output.stdout,
        &output.stderr,
    );
    Err(if output.success {
        CommandError {
            message: format!("Paradev did not confirm deleting workspace {workspace_id}."),
            ..failure
        }
    } else {
        failure
    })
}

/// Whether a JSON object in `stdout` lists `workspace_id` under `deleted`. Teardown
/// output can surround that object, so each line opening an object is tried.
fn lists_deleted(stdout: &[u8], workspace_id: &str) -> bool {
    let line_starts = std::iter::once(0).chain(
        stdout
            .iter()
            .enumerate()
            .filter(|(_, byte)| **byte == b'\n')
            .map(|(index, _)| index + 1),
    );
    line_starts
        .filter_map(|start| {
            stdout
                .get(start..)
                .filter(|rest| rest.first() == Some(&b'{'))
        })
        .any(|rest| {
            serde_json::Deserializer::from_slice(rest)
                .into_iter::<DeleteWorkspacesOutput>()
                .next()
                .is_some_and(|parsed| {
                    parsed.is_ok_and(|parsed| parsed.deleted.iter().any(|id| id == workspace_id))
                })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::{PathSource, ResolvedExecutables, ShellEnv};
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::sync::Arc;
    use tempfile::TempDir;

    fn runner_with_paradev(paradev: Option<PathBufLike>) -> ProcessRunner {
        let env = ShellEnv::with_executables(
            OsString::from("/usr/bin:/bin"),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: None,
                gh: None,
                paradev: paradev.map(|p| p.0),
            },
        );
        ProcessRunner::new(Arc::new(env))
    }

    struct PathBufLike(std::path::PathBuf);

    fn write_fake_paradev(dir: &Path, script_body: &str) -> PathBufLike {
        let script_path = dir.join("paradev");
        fs::write(&script_path, format!("#!/bin/sh\n{script_body}\n")).expect("write script");
        let mut perms = fs::metadata(&script_path)
            .expect("script metadata")
            .permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script_path, perms).expect("chmod +x");
        PathBufLike(script_path)
    }

    #[test]
    fn parses_recorded_paradev_json_and_filters_archived_or_incomplete_entries() {
        let recorded = br#"[
          {
            "id": "6fb15149-9cf6-452f-aa0e-a0102c42a518",
            "organizationId": "d14febfe-d53b-43a4-bf68-12525add2efe",
            "projectId": "cc5200b8-0fb7-4d38-9306-34948e02a2fe",
            "hostId": "38bd612cef16ab43276c4b1bf3f95fb4",
            "name": "local",
            "branch": "staging",
            "type": "local",
            "worktreePath": "/Users/gbastianelli/.paradev/projects/notom-platform",
            "worktreeExists": true,
            "archivedAt": null,
            "url": "paradev://v2-workspace/6fb15149-9cf6-452f-aa0e-a0102c42a518",
            "webUrl": "https://app.paradev.com/workspaces/6fb15149-9cf6-452f-aa0e-a0102c42a518"
          },
          {
            "id": "8b91b09b-9d82-40be-bd2d-3d04583d2d72",
            "branch": null,
            "worktreePath": "/Users/gbastianelli/.paradev/worktrees/canopy/wt-1",
            "archivedAt": "",
            "url": null
          },
          {
            "id": "archived-ws",
            "worktreePath": "/repos/archived",
            "archivedAt": "2026-12-01T10:00:00.000Z"
          },
          {
            "id": "   ",
            "worktreePath": "/repos/blank-id"
          },
          {
            "id": "missing-path",
            "worktreePath": ""
          }
        ]"#;

        let workspaces = parse_workspaces_json(recorded).expect("parse recorded workspaces");
        assert_eq!(
            workspaces,
            vec![
                ParadevWorkspace {
                    id: "6fb15149-9cf6-452f-aa0e-a0102c42a518".to_owned(),
                    worktree_path: "/Users/gbastianelli/.paradev/projects/notom-platform"
                        .to_owned(),
                    branch: Some("staging".to_owned()),
                    url: Some(
                        "paradev://v2-workspace/6fb15149-9cf6-452f-aa0e-a0102c42a518".to_owned()
                    ),
                },
                ParadevWorkspace {
                    id: "8b91b09b-9d82-40be-bd2d-3d04583d2d72".to_owned(),
                    worktree_path: "/Users/gbastianelli/.paradev/worktrees/canopy/wt-1".to_owned(),
                    branch: None,
                    url: None,
                },
            ]
        );

        let err = parse_workspaces_json(b"{not json").expect_err("malformed json must fail");
        assert!(
            err.message
                .contains("Failed to parse `paradev ws list --local --json` output")
        );
        assert_eq!(err.output, "{not json");
        assert_eq!(
            err.command.as_deref(),
            Some("paradev ws list --local --json")
        );
    }

    #[test]
    fn matches_workspace_paths_including_trailing_slashes_and_symlinks() {
        let temp = TempDir::new().expect("temp dir");
        let real_dir = temp.path().join("real-wt");
        let link_dir = temp.path().join("link-wt");
        fs::create_dir_all(&real_dir).expect("create real dir");
        symlink(&real_dir, &link_dir).expect("create symlink");

        let workspaces = vec![
            ParadevWorkspace {
                id: "ws-virtual".to_owned(),
                worktree_path: "/repos/canopy-wt/".to_owned(),
                branch: Some("feat/a".to_owned()),
                url: None,
            },
            ParadevWorkspace {
                id: "ws-real".to_owned(),
                worktree_path: real_dir.to_string_lossy().into_owned(),
                branch: Some("feat/b".to_owned()),
                url: None,
            },
        ];

        assert_eq!(
            find_matching_workspace(&workspaces, Path::new("/repos/canopy-wt")).map(|ws| ws.id),
            Some("ws-virtual".to_owned())
        );
        assert_eq!(
            find_matching_workspace(&workspaces, &link_dir).map(|ws| ws.id),
            Some("ws-real".to_owned())
        );
        assert_eq!(
            find_matching_workspace(&workspaces, Path::new("/repos/other")),
            None
        );
    }

    #[test]
    fn lookup_and_open_handle_success_absent_no_match_and_failures() {
        let temp = TempDir::new().expect("temp dir");
        let work_dir = temp.path().join("repo");
        let wt_dir = temp.path().join("wt-one");
        fs::create_dir_all(&work_dir).expect("create work dir");
        fs::create_dir_all(&wt_dir).expect("create wt dir");

        // 1. Absent paradev
        let absent_runner = runner_with_paradev(None);
        let absent_err = lookup_workspace_for_worktree(&absent_runner, &work_dir, &wt_dir)
            .expect_err("absent paradev must fail");
        assert!(absent_err.message.contains("not installed"));

        // 2. Success: matches and invokes `paradev ws open <id> --local` with closed stdin
        let log_file = temp.path().join("paradev-invocations.log");
        let wt_str = String::from_utf8_lossy(wt_dir.as_os_str().as_bytes()).into_owned();
        let success_script = format!(
            r#"printf '%s\n' "$*" >> '{}'
if [ "$1" = "ws" ] && [ "$2" = "list" ]; then
  printf '[{{"id":"ws-123","worktreePath":"{}","branch":"feat/x","url":"paradev://v2-workspace/ws-123"}}]\n'
  exit 0
fi
if [ "$1" = "ws" ] && [ "$2" = "open" ] && [ "$3" = "ws-123" ] && [ "$4" = "--local" ]; then
  # Verify stdin is EOF/closed
  if read -r _line; then
    echo "unexpected stdin" >&2
    exit 2
  fi
  exit 0
fi
echo "unexpected args: $*" >&2
exit 1"#,
            log_file.display(),
            wt_str
        );
        let ok_runner = runner_with_paradev(Some(write_fake_paradev(temp.path(), &success_script)));
        let matched = lookup_workspace_for_worktree(&ok_runner, &work_dir, &wt_dir)
            .expect("matching workspace");
        assert_eq!(matched.id, "ws-123");
        open_workspace(&ok_runner, &work_dir, "ws-123").expect("open workspace");
        let logged = fs::read_to_string(&log_file).expect("read log");
        assert_eq!(logged, "ws list --local --json\nws open ws-123 --local\n");

        // 3. No match
        let nomatch_script = r#"printf '[{"id":"ws-other","worktreePath":"/tmp/unrelated"}]\n'"#;
        let nomatch_runner =
            runner_with_paradev(Some(write_fake_paradev(temp.path(), nomatch_script)));
        let nomatch_err = lookup_workspace_for_worktree(&nomatch_runner, &work_dir, &wt_dir)
            .expect_err("unmatched worktree must fail");
        assert!(nomatch_err.message.contains("No Paradev workspace"));

        // 4. Failing `ws list`
        let fail_list_script = r#"echo "paradev daemon unreachable" >&2; exit 1"#;
        let fail_list_runner =
            runner_with_paradev(Some(write_fake_paradev(temp.path(), fail_list_script)));
        let list_err = lookup_workspace_for_worktree(&fail_list_runner, &work_dir, &wt_dir)
            .expect_err("ws list failure must return CommandError");
        assert!(list_err.message.contains("paradev daemon unreachable"));
        assert_eq!(list_err.exit_code, Some(1));

        // 5. Failing `ws open`
        let fail_open_script = r#"echo "workspace ws-123 failed to focus" >&2; exit 3"#;
        let fail_open_runner =
            runner_with_paradev(Some(write_fake_paradev(temp.path(), fail_open_script)));
        let open_err = open_workspace(&fail_open_runner, &work_dir, "ws-123")
            .expect_err("ws open failure must return CommandError");
        assert!(
            open_err
                .message
                .contains("workspace ws-123 failed to focus")
        );
        assert_eq!(open_err.exit_code, Some(3));

        // 6. Rejects empty or flag-like workspace IDs
        assert!(open_workspace(&ok_runner, &work_dir, "").is_err());
        assert!(open_workspace(&ok_runner, &work_dir, "--help").is_err());
    }

    #[test]
    fn finds_the_deleted_id_even_amid_teardown_output() {
        let pretty = b"Stopping containers...\n{\n  \"deleted\": [\"ws-1\"],\n  \"notFound\": []\n}\nDone.\n";
        assert!(lists_deleted(pretty, "ws-1"));
        assert!(lists_deleted(br#"{"deleted":["ws-1"]}"#, "ws-1"));
        assert!(!lists_deleted(pretty, "ws-2"));
        assert!(!lists_deleted(
            br#"{"deleted":[],"notFound":["ws-1"]}"#,
            "ws-1"
        ));
        assert!(!lists_deleted(b"not json\n", "ws-1"));
    }
}
