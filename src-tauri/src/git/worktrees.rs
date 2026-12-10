use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::history::is_valid_commit_oid;
use crate::git::runner::{GitRunMode, ProcessRunner};

/// Worktree entry parsed from `git worktree list --porcelain -z`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[expect(
    clippy::struct_excessive_bools,
    reason = "IPC DTO mirrors git worktree porcelain boolean attributes"
)]
pub struct WorktreeInfo {
    pub path: String,
    pub name: String,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub branch_ref: Option<String>,
    pub is_detached: bool,
    pub is_bare: bool,
    pub is_locked: bool,
    pub lock_reason: Option<String>,
    pub is_missing: bool,
    pub missing_reason: Option<String>,
    pub is_current: bool,
}

#[derive(Default)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "intermediate builder for WorktreeInfo porcelain fields"
)]
struct RawWorktreeStanza {
    path_bytes: Option<Vec<u8>>,
    head: Option<String>,
    branch_ref: Option<String>,
    is_detached: bool,
    is_bare: bool,
    is_locked: bool,
    lock_reason: Option<String>,
    is_missing: bool,
    missing_reason: Option<String>,
}

pub(crate) fn parse_worktree_list_porcelain_z(
    bytes: &[u8],
    current_repo_path: &Path,
) -> Result<Vec<WorktreeInfo>, CommandError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }

    let current_canonical =
        fs::canonicalize(current_repo_path).unwrap_or_else(|_| current_repo_path.to_path_buf());

    let mut worktrees = Vec::new();
    let mut current: Option<RawWorktreeStanza> = None;

    for token in bytes.split(|&byte| byte == b'\0') {
        if token.is_empty() {
            if let Some(stanza) = current.take() {
                worktrees.push(finalize_stanza(
                    stanza,
                    current_repo_path,
                    &current_canonical,
                )?);
            }
            continue;
        }

        if let Some(path_bytes) = token.strip_prefix(b"worktree ") {
            if let Some(previous) = current.take() {
                worktrees.push(finalize_stanza(
                    previous,
                    current_repo_path,
                    &current_canonical,
                )?);
            }
            current = Some(RawWorktreeStanza {
                path_bytes: Some(path_bytes.to_vec()),
                ..RawWorktreeStanza::default()
            });
            continue;
        }

        let stanza = current.as_mut().ok_or_else(|| {
            CommandError::internal("Worktree attribute appeared before `worktree <path>` line.")
        })?;

        if let Some(head_bytes) = token.strip_prefix(b"HEAD ") {
            let head_str = String::from_utf8_lossy(head_bytes).trim().to_owned();
            stanza.head = is_valid_commit_oid(&head_str).then_some(head_str);
        } else if let Some(branch_bytes) = token.strip_prefix(b"branch ") {
            let branch_ref = String::from_utf8_lossy(branch_bytes).into_owned();
            stanza.branch_ref = (!branch_ref.is_empty()).then_some(branch_ref);
        } else if token == b"detached" {
            stanza.is_detached = true;
        } else if token == b"bare" {
            stanza.is_bare = true;
        } else if token == b"locked" {
            stanza.is_locked = true;
            stanza.lock_reason = None;
        } else if let Some(reason_bytes) = token.strip_prefix(b"locked ") {
            stanza.is_locked = true;
            stanza.lock_reason = non_empty_lossy(reason_bytes);
        } else if token == b"prunable" {
            stanza.is_missing = true;
            stanza.missing_reason = None;
        } else if let Some(reason_bytes) = token.strip_prefix(b"prunable ") {
            stanza.is_missing = true;
            stanza.missing_reason = non_empty_lossy(reason_bytes);
        }
    }

    if let Some(stanza) = current.take() {
        worktrees.push(finalize_stanza(
            stanza,
            current_repo_path,
            &current_canonical,
        )?);
    }

    Ok(worktrees)
}

pub(crate) fn read_worktrees(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Vec<WorktreeInfo>, CommandError> {
    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["worktree", "list", "--porcelain", "-z"],
    )?;
    let mut worktrees = parse_worktree_list_porcelain_z(&output.stdout, repo_path)?;

    if let Some(separate_git_dir) = read_primary_separate_git_dir(runner, repo_path)? {
        let canonical_repo =
            fs::canonicalize(repo_path).unwrap_or_else(|_| repo_path.to_path_buf());
        let repo_path_str = canonical_repo.to_string_lossy().into_owned();
        let repo_name = canonical_repo.file_name().map_or_else(
            || repo_path_str.clone(),
            |entry| entry.to_string_lossy().into_owned(),
        );

        for wt in &mut worktrees {
            if wt.is_bare || wt.is_missing {
                continue;
            }
            if fs::canonicalize(&wt.path).is_ok_and(|canonical_wt| canonical_wt == separate_git_dir)
            {
                wt.path.clone_from(&repo_path_str);
                wt.name.clone_from(&repo_name);
                wt.is_current = true;
            }
        }
    }

    Ok(worktrees)
}

fn read_primary_separate_git_dir(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Option<PathBuf>, CommandError> {
    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--git-dir", "--git-common-dir"],
    )?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut lines = stdout.lines();
    let Some(raw_git_dir) = lines.next() else {
        return Ok(None);
    };
    let Some(raw_common_dir) = lines.next() else {
        return Ok(None);
    };

    let git_dir = resolve_canonical_git_path(repo_path, raw_git_dir);
    let common_dir = resolve_canonical_git_path(repo_path, raw_common_dir);
    let canonical_repo = fs::canonicalize(repo_path).unwrap_or_else(|_| repo_path.to_path_buf());

    if git_dir == common_dir && common_dir != canonical_repo {
        Ok(Some(common_dir))
    } else {
        Ok(None)
    }
}

fn resolve_canonical_git_path(repo_path: &Path, raw: &str) -> PathBuf {
    let candidate = Path::new(raw);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        repo_path.join(candidate)
    };
    fs::canonicalize(&joined).unwrap_or(joined)
}

fn finalize_stanza(
    stanza: RawWorktreeStanza,
    current_repo_path: &Path,
    current_canonical: &PathBuf,
) -> Result<WorktreeInfo, CommandError> {
    let path_bytes = stanza
        .path_bytes
        .ok_or_else(|| CommandError::internal("Worktree stanza missing path."))?;
    let path_os = OsStr::from_bytes(&path_bytes);
    let path_ref = Path::new(path_os);
    let path = path_ref.to_string_lossy().into_owned();
    let name = path_ref.file_name().map_or_else(
        || path.clone(),
        |entry| entry.to_string_lossy().into_owned(),
    );

    let branch = stanza.branch_ref.as_deref().map(|ref_name| {
        ref_name
            .strip_prefix("refs/heads/")
            .unwrap_or(ref_name)
            .to_owned()
    });

    let is_current = if path_ref == current_repo_path {
        true
    } else if !stanza.is_missing {
        fs::canonicalize(path_ref).is_ok_and(|canonical| &canonical == current_canonical)
    } else {
        false
    };

    Ok(WorktreeInfo {
        path,
        name,
        head: stanza.head,
        branch,
        branch_ref: stanza.branch_ref,
        is_detached: stanza.is_detached,
        is_bare: stanza.is_bare,
        is_locked: stanza.is_locked,
        lock_reason: stanza.lock_reason,
        is_missing: stanza.is_missing,
        missing_reason: stanza.missing_reason,
        is_current,
    })
}

fn non_empty_lossy(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes).into_owned();
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_recorded_worktree_porcelain_z_variants() {
        let mut raw = Vec::new();
        raw.extend_from_slice(
            b"worktree /repos/canopy\0\
HEAD 1111111111111111111111111111111111111111\0\
branch refs/heads/main\0\0",
        );
        raw.extend_from_slice(
            b"worktree /repos/wt-detached\0\
HEAD 2222222222222222222222222222222222222222\0\
detached\0\
locked manually locked\0\0",
        );
        raw.extend_from_slice(
            b"worktree /repos/wt missing caf\xc3\xa9\0\
HEAD 0000000000000000000000000000000000000000\0\
detached\0\
prunable gitdir file points to non-existent location\0\
future-flag value\0\0",
        );

        let parsed = parse_worktree_list_porcelain_z(&raw, Path::new("/repos/wt-detached"))
            .expect("parse porcelain-z");

        assert_eq!(
            parsed,
            vec![
                WorktreeInfo {
                    path: "/repos/canopy".to_owned(),
                    name: "canopy".to_owned(),
                    head: Some("1111111111111111111111111111111111111111".to_owned()),
                    branch: Some("main".to_owned()),
                    branch_ref: Some("refs/heads/main".to_owned()),
                    is_detached: false,
                    is_bare: false,
                    is_locked: false,
                    lock_reason: None,
                    is_missing: false,
                    missing_reason: None,
                    is_current: false,
                },
                WorktreeInfo {
                    path: "/repos/wt-detached".to_owned(),
                    name: "wt-detached".to_owned(),
                    head: Some("2222222222222222222222222222222222222222".to_owned()),
                    branch: None,
                    branch_ref: None,
                    is_detached: true,
                    is_bare: false,
                    is_locked: true,
                    lock_reason: Some("manually locked".to_owned()),
                    is_missing: false,
                    missing_reason: None,
                    is_current: true,
                },
                WorktreeInfo {
                    path: "/repos/wt missing café".to_owned(),
                    name: "wt missing café".to_owned(),
                    head: None,
                    branch: None,
                    branch_ref: None,
                    is_detached: true,
                    is_bare: false,
                    is_locked: false,
                    lock_reason: None,
                    is_missing: true,
                    missing_reason: Some("gitdir file points to non-existent location".to_owned(),),
                    is_current: false,
                },
            ]
        );
    }

    #[test]
    fn parses_bare_and_reasonless_flags_and_rejects_missing_header() {
        let raw = b"worktree /repos/bare.git\0bare\0locked\0prunable\0";
        let parsed = parse_worktree_list_porcelain_z(raw, Path::new("/other")).expect("parse bare");
        assert_eq!(parsed.len(), 1);
        assert!(parsed[0].is_bare);
        assert!(parsed[0].is_locked);
        assert_eq!(parsed[0].lock_reason, None);
        assert!(parsed[0].is_missing);
        assert_eq!(parsed[0].missing_reason, None);

        let malformed = b"HEAD 1111111111111111111111111111111111111111\0\0";
        assert!(parse_worktree_list_porcelain_z(malformed, Path::new("/other")).is_err());
    }
}
