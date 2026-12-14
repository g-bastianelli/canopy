use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::git::stash_apply::{StashApplyState, current_generation, current_stash_apply};

/// Which side of the working copy an entry belongs to (AC-018).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorkingCopySide {
    Staged,
    Unstaged,
}

/// Change type for a file in the working copy or index (AC-018, AC-089).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorkingCopyChangeType {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    TypeChanged,
    Untracked,
    Conflicted,
}

/// One staged or unstaged entry read from `git status --porcelain=v2 -z`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkingCopyEntry {
    pub path: String,
    pub old_path: Option<String>,
    pub path_bytes: Vec<u8>,
    pub old_path_bytes: Option<Vec<u8>>,
    pub change_type: WorkingCopyChangeType,
    pub side: WorkingCopySide,
    pub conflicted: bool,
}

/// Multi-step repository operation currently in progress, detected from git's
/// state files rather than localized messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum RepositoryOperation {
    None,
    Merge,
    Rebase,
    CherryPick,
}

/// Complete working-copy status payload for a repository session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkingCopyStatus {
    pub entries: Vec<WorkingCopyEntry>,
    pub changed_file_count: u32,
    pub operation: RepositoryOperation,
    pub operation_identity: Option<String>,
    pub can_skip_operation: bool,
    /// Conflicted stash apply held by Canopy; absent after a relaunch (D18).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stash_apply: Option<StashApplyState>,
}

/// Reads working-copy status and active operation for `repo_path` with
/// `GIT_OPTIONAL_LOCKS=0`.
pub(crate) fn read_working_copy_status(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<WorkingCopyStatus, CommandError> {
    let stash_apply_gen = current_generation(repo_path);
    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["status", "--porcelain=v2", "-z", "--untracked-files=all"],
    )?;
    let (entries, changed_file_count) = parse_status_v2_z(&output.stdout)?;
    let git_dir = resolve_git_dir(runner, repo_path)?;
    let operation = detect_repository_operation_in_git_dir(&git_dir);
    let operation_identity = detect_operation_identity(runner, repo_path, &git_dir, operation);
    let can_skip_operation =
        detect_can_skip_operation(runner, repo_path, &git_dir, operation, &entries);
    let stash_apply = current_stash_apply(runner, repo_path, operation, &entries, stash_apply_gen)?;

    Ok(WorkingCopyStatus {
        entries,
        changed_file_count,
        operation,
        operation_identity,
        can_skip_operation,
        stash_apply,
    })
}

fn read_head_oid_lossy(runner: &ProcessRunner, repo_path: &Path) -> String {
    runner
        .run_git_output(
            repo_path,
            GitRunMode::Read,
            ["rev-parse", "--verify", "--quiet", "HEAD"],
        )
        .ok()
        .filter(|out| out.success)
        .map_or_else(String::new, |out| {
            String::from_utf8_lossy(&out.stdout).trim().to_owned()
        })
}

fn digest_git_dir_file(path: &Path) -> String {
    const FNV128_OFFSET: u128 = 0x6c62_272e_07bb_0142_62b8_2175_6295_c58d;
    const FNV128_PRIME: u128 = 0x0000_0000_0100_0000_0000_0000_0000_013b;
    let Ok(bytes) = fs::read(path) else {
        return String::new();
    };
    let mut hash = FNV128_OFFSET;
    for &byte in &bytes {
        hash ^= u128::from(byte);
        hash = hash.wrapping_mul(FNV128_PRIME);
    }
    format!("{}:{hash:032x}", bytes.len())
}

fn operation_instance_discriminator(path: &Path) -> String {
    let Ok(meta) = fs::metadata(path) else {
        return String::new();
    };
    format!(
        "{}:{}:{}:{}:{}",
        meta.ino(),
        meta.mtime(),
        meta.mtime_nsec(),
        meta.ctime(),
        meta.ctime_nsec()
    )
}

fn read_git_dir_trimmed(path: &Path) -> String {
    fs::read(path).map_or_else(
        |_| String::new(),
        |bytes| String::from_utf8_lossy(&bytes).trim().to_owned(),
    )
}

fn detect_operation_identity(
    runner: &ProcessRunner,
    repo_path: &Path,
    git_dir: &Path,
    operation: RepositoryOperation,
) -> Option<String> {
    match operation {
        RepositoryOperation::None => None,
        RepositoryOperation::Merge => {
            let merge_head_path = git_dir.join("MERGE_HEAD");
            let head = read_head_oid_lossy(runner, repo_path);
            let merge_head = read_git_dir_trimmed(&merge_head_path);
            let merge_mode = read_git_dir_trimmed(&git_dir.join("MERGE_MODE"));
            let instance = operation_instance_discriminator(&merge_head_path);
            Some(format!("merge:{head}:{merge_head}:{merge_mode}:{instance}"))
        }
        RepositoryOperation::Rebase => {
            let rebase_merge = git_dir.join("rebase-merge");
            if rebase_merge.exists() {
                let orig_head_path = rebase_merge.join("orig-head");
                let orig_head = read_git_dir_trimmed(&orig_head_path);
                let onto = read_git_dir_trimmed(&rebase_merge.join("onto"));
                let head_name = read_git_dir_trimmed(&rebase_merge.join("head-name"));
                let msgnum = read_git_dir_trimmed(&rebase_merge.join("msgnum"));
                let end = read_git_dir_trimmed(&rebase_merge.join("end"));
                let stopped = read_git_dir_trimmed(&rebase_merge.join("stopped-sha"));
                let amend = read_git_dir_trimmed(&rebase_merge.join("amend"));
                let instance = operation_instance_discriminator(&orig_head_path);
                Some(format!(
                    "rebase-merge:{orig_head}:{onto}:{head_name}:{msgnum}:{end}:{stopped}:{amend}:{instance}"
                ))
            } else {
                let rebase_apply = git_dir.join("rebase-apply");
                let orig_head_path = rebase_apply.join("orig-head");
                let orig_head = read_git_dir_trimmed(&orig_head_path);
                let onto = read_git_dir_trimmed(&rebase_apply.join("onto"));
                let head_name = read_git_dir_trimmed(&rebase_apply.join("head-name"));
                let next = read_git_dir_trimmed(&rebase_apply.join("next"));
                let last = read_git_dir_trimmed(&rebase_apply.join("last"));
                let original_commit = read_git_dir_trimmed(&rebase_apply.join("original-commit"));
                let instance = operation_instance_discriminator(&orig_head_path);
                Some(format!(
                    "rebase-apply:{orig_head}:{onto}:{head_name}:{next}:{last}:{original_commit}:{instance}"
                ))
            }
        }
        RepositoryOperation::CherryPick => {
            let cp_head_path = git_dir.join("CHERRY_PICK_HEAD");
            let seq_dir = git_dir.join("sequencer");
            let seq_head_path = seq_dir.join("head");
            let head = read_head_oid_lossy(runner, repo_path);
            let cp_head = read_git_dir_trimmed(&cp_head_path);
            let seq_head = read_git_dir_trimmed(&seq_head_path);
            let seq_todo_digest = digest_git_dir_file(&seq_dir.join("todo"));
            let cp_instance = operation_instance_discriminator(&cp_head_path);
            let seq_instance = operation_instance_discriminator(&seq_head_path);
            Some(format!(
                "cherry-pick:{head}:{cp_head}:{seq_head}:{seq_todo_digest}:{cp_instance}:{seq_instance}"
            ))
        }
    }
}

fn has_hidden_tracked_index_flags(runner: &ProcessRunner, repo_path: &Path) -> bool {
    let Ok(output) =
        runner.run_git_output(repo_path, GitRunMode::Read, ["ls-files", "-v", "-z", "--"])
    else {
        return true;
    };
    if !output.success {
        return true;
    }
    for record in output.stdout.split(|byte| *byte == b'\0') {
        if let Some(&status_byte) = record.first()
            && (status_byte == b'S' || status_byte.is_ascii_lowercase())
        {
            return true;
        }
    }
    false
}

/// Detects whether a stopped rebase or cherry-pick can be skipped because all
/// conflicts are resolved, nothing remains staged to commit, and no tracked
/// file has unstaged or index-flagged changes that `--skip` would silently
/// overwrite (AC-092, D8, AGENTS.md § Non-negotiables).
fn detect_can_skip_operation(
    runner: &ProcessRunner,
    repo_path: &Path,
    git_dir: &Path,
    operation: RepositoryOperation,
    entries: &[WorkingCopyEntry],
) -> bool {
    if entries.iter().any(|entry| {
        entry.conflicted
            || entry.side == WorkingCopySide::Staged
            || (entry.side == WorkingCopySide::Unstaged
                && entry.change_type != WorkingCopyChangeType::Untracked)
    }) {
        return false;
    }

    match operation {
        RepositoryOperation::None | RepositoryOperation::Merge => return false,
        RepositoryOperation::Rebase => {
            let rebase_merge = git_dir.join("rebase-merge");
            if rebase_merge.exists()
                && (!rebase_merge.join("stopped-sha").exists()
                    || rebase_merge.join("amend").exists())
            {
                return false;
            }
        }
        RepositoryOperation::CherryPick => {
            if !git_dir.join("CHERRY_PICK_HEAD").exists() {
                return false;
            }
        }
    }

    if has_hidden_tracked_index_flags(runner, repo_path) {
        return false;
    }

    is_index_clean_against_head(runner, repo_path)
}

fn is_index_clean_against_head(runner: &ProcessRunner, repo_path: &Path) -> bool {
    let Ok(diff_out) = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["diff-index", "--quiet", "--cached", "HEAD", "--"],
    ) else {
        return false;
    };
    if diff_out.success {
        return true;
    }
    if diff_out.exit_code == Some(1) {
        return false;
    }
    // Exit 128 can occur on an unborn HEAD; fall back to checking staged files.
    runner
        .run_git_output(repo_path, GitRunMode::Read, ["ls-files", "--cached"])
        .is_ok_and(|ls_out| ls_out.success && ls_out.stdout.is_empty())
}

/// Detects an in-progress merge, rebase, or cherry-pick purely from git's
/// state files inside `git_dir`.
#[must_use]
pub(crate) fn detect_repository_operation_in_git_dir(git_dir: &Path) -> RepositoryOperation {
    let rebase_merge = git_dir.join("rebase-merge");
    let rebase_apply = git_dir.join("rebase-apply");
    let is_rebase = rebase_merge.exists()
        || rebase_apply.join("rebasing").exists()
        || (rebase_apply.is_dir() && !rebase_apply.join("applying").exists());
    if is_rebase {
        return RepositoryOperation::Rebase;
    }
    if git_dir.join("MERGE_HEAD").exists() {
        return RepositoryOperation::Merge;
    }
    if git_dir.join("CHERRY_PICK_HEAD").exists() || has_active_cherry_pick_sequencer(git_dir) {
        return RepositoryOperation::CherryPick;
    }
    RepositoryOperation::None
}

fn has_active_cherry_pick_sequencer(git_dir: &Path) -> bool {
    let todo_path = git_dir.join("sequencer").join("todo");
    let Ok(contents) = fs::read(todo_path) else {
        return false;
    };
    contents.split(|&byte| byte == b'\n').any(|line| {
        let trimmed = trim_leading_ascii_whitespace(line);
        !trimmed.is_empty()
            && !trimmed.starts_with(b"#")
            && (trimmed.starts_with(b"pick ") || trimmed.starts_with(b"p "))
    })
}

fn trim_leading_ascii_whitespace(mut bytes: &[u8]) -> &[u8] {
    while let Some((&first, rest)) = bytes.split_first() {
        if first.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

pub(crate) fn resolve_git_dir(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<PathBuf, CommandError> {
    let output = runner.run_git(repo_path, GitRunMode::Read, ["rev-parse", "--git-dir"])?;
    let trimmed = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
    if trimmed.is_empty() {
        return Err(CommandError::internal(
            "Git returned an empty path for `rev-parse --git-dir`.",
        ));
    }
    let raw = Path::new(OsStr::from_bytes(trimmed));
    if raw.is_absolute() {
        Ok(raw.to_path_buf())
    } else {
        Ok(repo_path.join(raw))
    }
}

/// Parses `git status --porcelain=v2 -z` output into entries and the count of
/// unique changed files.
pub(crate) fn parse_status_v2_z(
    stdout: &[u8],
) -> Result<(Vec<WorkingCopyEntry>, u32), CommandError> {
    let mut entries = Vec::new();
    let mut unique_paths: BTreeSet<Vec<u8>> = BTreeSet::new();
    let mut cursor = stdout;

    while let Some(record) = next_nul_record(&mut cursor) {
        if record.is_empty() || record.starts_with(b"# ") || record.starts_with(b"! ") {
            continue;
        }

        if let Some(path_bytes) = record.strip_prefix(b"? ") {
            if path_bytes.is_empty() {
                return Err(CommandError::internal(
                    "Untracked git status record had an empty path.",
                ));
            }
            unique_paths.insert(path_bytes.to_vec());
            entries.push(WorkingCopyEntry {
                path: String::from_utf8_lossy(path_bytes).into_owned(),
                old_path: None,
                path_bytes: path_bytes.to_vec(),
                old_path_bytes: None,
                change_type: WorkingCopyChangeType::Untracked,
                side: WorkingCopySide::Unstaged,
                conflicted: false,
            });
            continue;
        }

        if record.starts_with(b"1 ") {
            let (staged_code, unstaged_code) = parse_xy_codes(record)?;
            let path_bytes = extract_path_after_spaces(record, 8)?;
            push_xy_entries(
                &mut entries,
                &mut unique_paths,
                staged_code,
                unstaged_code,
                path_bytes,
                None,
            )?;
            continue;
        }

        if record.starts_with(b"2 ") {
            let (staged_code, unstaged_code) = parse_xy_codes(record)?;
            let path_bytes = extract_path_after_spaces(record, 9)?;
            let orig_path_bytes = next_nul_record(&mut cursor).ok_or_else(|| {
                CommandError::internal(
                    "Missing original path after rename/copy entry in git status output.",
                )
            })?;
            if orig_path_bytes.is_empty() {
                return Err(CommandError::internal(
                    "Rename/copy entry in git status output had an empty original path.",
                ));
            }
            push_xy_entries(
                &mut entries,
                &mut unique_paths,
                staged_code,
                unstaged_code,
                path_bytes,
                Some(orig_path_bytes),
            )?;
            continue;
        }

        if record.starts_with(b"u ") {
            let _ = parse_xy_codes(record)?;
            let path_bytes = extract_path_after_spaces(record, 10)?;
            unique_paths.insert(path_bytes.to_vec());
            entries.push(WorkingCopyEntry {
                path: String::from_utf8_lossy(path_bytes).into_owned(),
                old_path: None,
                path_bytes: path_bytes.to_vec(),
                old_path_bytes: None,
                change_type: WorkingCopyChangeType::Conflicted,
                side: WorkingCopySide::Unstaged,
                conflicted: true,
            });
            continue;
        }

        return Err(CommandError::internal(format!(
            "Unexpected git status porcelain v2 record: `{}`",
            String::from_utf8_lossy(record)
        )));
    }

    entries.sort_by(|left, right| {
        left.path_bytes
            .cmp(&right.path_bytes)
            .then_with(|| left.side.cmp(&right.side))
    });

    let changed_file_count = u32::try_from(unique_paths.len()).unwrap_or(u32::MAX);
    Ok((entries, changed_file_count))
}

fn next_nul_record<'a>(cursor: &mut &'a [u8]) -> Option<&'a [u8]> {
    if cursor.is_empty() {
        return None;
    }
    if let Some(pos) = cursor.iter().position(|&byte| byte == b'\0') {
        let token = &cursor[..pos];
        *cursor = &cursor[pos + 1..];
        Some(token)
    } else {
        let token = *cursor;
        *cursor = &[];
        Some(token)
    }
}

fn parse_xy_codes(record: &[u8]) -> Result<(u8, u8), CommandError> {
    if record.len() < 5 || record[1] != b' ' || record[4] != b' ' {
        return Err(CommandError::internal(format!(
            "Malformed XY status field in git status record: `{}`",
            String::from_utf8_lossy(record)
        )));
    }
    Ok((record[2], record[3]))
}

fn extract_path_after_spaces(record: &[u8], space_count: usize) -> Result<&[u8], CommandError> {
    let mut seen_spaces = 0usize;
    for (idx, &byte) in record.iter().enumerate() {
        if byte == b' ' {
            seen_spaces += 1;
            if seen_spaces == space_count {
                let path = &record[idx + 1..];
                if path.is_empty() {
                    return Err(CommandError::internal(
                        "Git status record contained an empty file path.",
                    ));
                }
                return Ok(path);
            }
        }
    }
    Err(CommandError::internal(format!(
        "Git status record had fewer than {space_count} field separators: `{}`",
        String::from_utf8_lossy(record)
    )))
}

fn entry_orig_path_for_code(code: u8, orig_path_bytes: Option<&[u8]>) -> Option<&[u8]> {
    if matches!(code, b'R' | b'C') {
        orig_path_bytes
    } else {
        None
    }
}

fn push_xy_entries(
    entries: &mut Vec<WorkingCopyEntry>,
    unique_paths: &mut BTreeSet<Vec<u8>>,
    staged_code: u8,
    unstaged_code: u8,
    path_bytes: &[u8],
    orig_path_bytes: Option<&[u8]>,
) -> Result<(), CommandError> {
    let path = String::from_utf8_lossy(path_bytes).into_owned();

    if staged_code != b'.' {
        let change_type = map_porcelain_change_code(staged_code)?;
        let staged_orig = entry_orig_path_for_code(staged_code, orig_path_bytes);
        unique_paths.insert(path_bytes.to_vec());
        entries.push(WorkingCopyEntry {
            path: path.clone(),
            old_path: staged_orig.map(|bytes| String::from_utf8_lossy(bytes).into_owned()),
            path_bytes: path_bytes.to_vec(),
            old_path_bytes: staged_orig.map(<[u8]>::to_vec),
            change_type,
            side: WorkingCopySide::Staged,
            conflicted: false,
        });
    }

    if unstaged_code != b'.' {
        let change_type = map_porcelain_change_code(unstaged_code)?;
        let unstaged_orig = entry_orig_path_for_code(unstaged_code, orig_path_bytes);
        unique_paths.insert(path_bytes.to_vec());
        entries.push(WorkingCopyEntry {
            path,
            old_path: unstaged_orig.map(|bytes| String::from_utf8_lossy(bytes).into_owned()),
            path_bytes: path_bytes.to_vec(),
            old_path_bytes: unstaged_orig.map(<[u8]>::to_vec),
            change_type,
            side: WorkingCopySide::Unstaged,
            conflicted: false,
        });
    }

    Ok(())
}

fn map_porcelain_change_code(code: u8) -> Result<WorkingCopyChangeType, CommandError> {
    match code {
        b'A' => Ok(WorkingCopyChangeType::Added),
        b'M' => Ok(WorkingCopyChangeType::Modified),
        b'D' => Ok(WorkingCopyChangeType::Deleted),
        b'R' => Ok(WorkingCopyChangeType::Renamed),
        b'C' => Ok(WorkingCopyChangeType::Copied),
        b'T' => Ok(WorkingCopyChangeType::TypeChanged),
        _ => Err(CommandError::internal(format!(
            "Unsupported git status change code `{}`.",
            char::from(code)
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::ffi::OsString;
    use std::fs;
    use std::os::unix::ffi::OsStringExt;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn real_git_runner() -> ProcessRunner {
        let env = ShellEnv::detect();
        assert!(env.executable(ExecutableKind::Git).is_some());
        ProcessRunner::new(Arc::new(env))
    }

    fn git_run<I, S>(runner: &ProcessRunner, dir: &Path, args: I) -> String
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let output = runner
            .run_git(dir, GitRunMode::Mutation, args)
            .expect("git command succeeds");
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    fn init_repo(runner: &ProcessRunner, dir: &Path) {
        fs::create_dir_all(dir).expect("create repo dir");
        git_run(runner, dir, ["init", "-b", "main"]);
        git_run(runner, dir, ["config", "core.hooksPath", "/dev/null"]);
        git_run(runner, dir, ["config", "commit.gpgsign", "false"]);
        git_run(runner, dir, ["config", "user.name", "Canopy Test"]);
        git_run(runner, dir, ["config", "user.email", "test@example.com"]);
    }

    fn commit_file(runner: &ProcessRunner, dir: &Path, rel: &str, content: &str, message: &str) {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&path, content).expect("write file");
        git_run(runner, dir, ["add", rel]);
        git_run(runner, dir, ["commit", "-m", message]);
    }

    #[test]
    fn parses_clean_empty_output() {
        let (entries, count) = parse_status_v2_z(b"").expect("clean status");
        assert_eq!(entries, Vec::new());
        assert_eq!(count, 0);
    }

    #[test]
    fn parses_staged_unstaged_partially_staged_renames_untracked_and_conflicts() {
        let mut raw = Vec::new();
        // Header and ignored lines must be skipped safely.
        raw.extend_from_slice(b"# branch.oid 1234567\0");
        raw.extend_from_slice(b"! ignored.log\0");
        // Ordinary modified in both index and worktree (MM -> 2 entries, 1 unique file).
        raw.extend_from_slice(b"1 MM N... 100644 100644 100644 1111111 2222222 src/main.rs\0");
        // Staged added, unstaged deleted (AD).
        raw.extend_from_slice(
            b"1 AD N... 000000 100644 000000 0000000 3333333 added-then-deleted.txt\0",
        );
        // Staged typechange only (T.).
        raw.extend_from_slice(b"1 T. N... 100644 120000 120000 4444444 5555555 link.txt\0");
        // Renamed and further modified in worktree (RM -> 2 entries, 1 unique file).
        raw.extend_from_slice(
            b"2 RM N... 100644 100644 100644 6666666 7777777 R095 new name/file.ts\0old name/file.ts\0",
        );
        // Copied in index (C.).
        raw.extend_from_slice(
            b"2 C. N... 100644 100644 100644 8888888 9999999 C100 docs/copy.md\0docs/orig.md\0",
        );
        // Untracked file with spaces, quotes, and newline.
        raw.extend_from_slice(b"? dir with spaces/unusual \"quote\"\nfile.txt\0");
        // Non-UTF-8 untracked path.
        raw.extend_from_slice(b"? bad\xffbyte.bin\0");
        // Conflicted file (UU).
        raw.extend_from_slice(
            b"u UU N... 100644 100644 100644 100644 aaaaaaa bbbbbbb ccccccc conflict.txt\0",
        );

        let (entries, count) = parse_status_v2_z(&raw).expect("parse recorded output");
        assert_eq!(count, 8);
        assert_eq!(entries.len(), 11);

        let by_path_and_side = |path: &str, side: WorkingCopySide| -> &WorkingCopyEntry {
            entries
                .iter()
                .find(|entry| entry.path == path && entry.side == side)
                .expect("expected entry")
        };

        let mm_staged = by_path_and_side("src/main.rs", WorkingCopySide::Staged);
        assert_eq!(mm_staged.change_type, WorkingCopyChangeType::Modified);
        assert!(!mm_staged.conflicted);

        let mm_unstaged = by_path_and_side("src/main.rs", WorkingCopySide::Unstaged);
        assert_eq!(mm_unstaged.change_type, WorkingCopyChangeType::Modified);
        assert!(!mm_unstaged.conflicted);

        let ad_staged = by_path_and_side("added-then-deleted.txt", WorkingCopySide::Staged);
        assert_eq!(ad_staged.change_type, WorkingCopyChangeType::Added);
        let ad_unstaged = by_path_and_side("added-then-deleted.txt", WorkingCopySide::Unstaged);
        assert_eq!(ad_unstaged.change_type, WorkingCopyChangeType::Deleted);

        let type_staged = by_path_and_side("link.txt", WorkingCopySide::Staged);
        assert_eq!(type_staged.change_type, WorkingCopyChangeType::TypeChanged);

        let renamed_staged = by_path_and_side("new name/file.ts", WorkingCopySide::Staged);
        assert_eq!(renamed_staged.change_type, WorkingCopyChangeType::Renamed);
        assert_eq!(renamed_staged.old_path.as_deref(), Some("old name/file.ts"));
        assert_eq!(
            renamed_staged.old_path_bytes.as_deref(),
            Some(b"old name/file.ts".as_slice())
        );
        let renamed_unstaged = by_path_and_side("new name/file.ts", WorkingCopySide::Unstaged);
        assert_eq!(
            renamed_unstaged.change_type,
            WorkingCopyChangeType::Modified
        );
        assert_eq!(renamed_unstaged.old_path, None);

        let copied_staged = by_path_and_side("docs/copy.md", WorkingCopySide::Staged);
        assert_eq!(copied_staged.change_type, WorkingCopyChangeType::Copied);
        assert_eq!(copied_staged.old_path.as_deref(), Some("docs/orig.md"));

        // Unstaged rename (.R) preserves original path on the unstaged entry.
        let mut unstaged_rename_raw = Vec::new();
        unstaged_rename_raw.extend_from_slice(
            b"2 .R N... 100644 100644 100644 1111111 2222222 R100 moved/new.txt\0moved/old.txt\0",
        );
        let (unstaged_rename_entries, unstaged_rename_count) =
            parse_status_v2_z(&unstaged_rename_raw).expect("parse unstaged rename");
        assert_eq!(unstaged_rename_count, 1);
        assert_eq!(unstaged_rename_entries.len(), 1);
        assert_eq!(unstaged_rename_entries[0].side, WorkingCopySide::Unstaged);
        assert_eq!(
            unstaged_rename_entries[0].change_type,
            WorkingCopyChangeType::Renamed
        );
        assert_eq!(
            unstaged_rename_entries[0].old_path.as_deref(),
            Some("moved/old.txt")
        );
        assert_eq!(
            unstaged_rename_entries[0].old_path_bytes.as_deref(),
            Some(b"moved/old.txt".as_slice())
        );

        let unusual = by_path_and_side(
            "dir with spaces/unusual \"quote\"\nfile.txt",
            WorkingCopySide::Unstaged,
        );
        assert_eq!(unusual.change_type, WorkingCopyChangeType::Untracked);

        let non_utf8 = entries
            .iter()
            .find(|entry| entry.path_bytes == b"bad\xffbyte.bin")
            .expect("non-utf8 entry");
        assert_eq!(non_utf8.change_type, WorkingCopyChangeType::Untracked);
        assert_eq!(non_utf8.path, "bad\u{FFFD}byte.bin");

        let conflicted = by_path_and_side("conflict.txt", WorkingCopySide::Unstaged);
        assert_eq!(conflicted.change_type, WorkingCopyChangeType::Conflicted);
        assert!(conflicted.conflicted);
    }

    #[test]
    fn parses_all_unmerged_conflict_codes() {
        let mut raw = Vec::new();
        for (code, file) in [
            ("DD", "dd.txt"),
            ("AU", "au.txt"),
            ("UD", "ud.txt"),
            ("UA", "ua.txt"),
            ("DU", "du.txt"),
            ("AA", "aa.txt"),
            ("UU", "uu.txt"),
        ] {
            raw.extend_from_slice(
                format!("u {code} N... 100644 100644 100644 100644 aaa bbb ccc {file}\0")
                    .as_bytes(),
            );
        }

        let (entries, count) = parse_status_v2_z(&raw).expect("parse conflict codes");
        assert_eq!(count, 7);
        assert_eq!(entries.len(), 7);
        assert!(entries.iter().all(|entry| {
            entry.conflicted
                && entry.side == WorkingCopySide::Unstaged
                && entry.change_type == WorkingCopyChangeType::Conflicted
        }));
    }

    #[test]
    fn detects_operations_from_git_dir_state_files() {
        let temp = TempDir::new().expect("temp dir");
        let git_dir = temp.path();

        assert_eq!(
            detect_repository_operation_in_git_dir(git_dir),
            RepositoryOperation::None
        );

        fs::write(
            git_dir.join("MERGE_HEAD"),
            "1111111111111111111111111111111111111111\n",
        )
        .expect("write MERGE_HEAD");
        assert_eq!(
            detect_repository_operation_in_git_dir(git_dir),
            RepositoryOperation::Merge
        );
        fs::remove_file(git_dir.join("MERGE_HEAD")).expect("remove MERGE_HEAD");

        fs::write(
            git_dir.join("CHERRY_PICK_HEAD"),
            "2222222222222222222222222222222222222222\n",
        )
        .expect("write CHERRY_PICK_HEAD");
        assert_eq!(
            detect_repository_operation_in_git_dir(git_dir),
            RepositoryOperation::CherryPick
        );
        fs::remove_file(git_dir.join("CHERRY_PICK_HEAD")).expect("remove CHERRY_PICK_HEAD");

        fs::create_dir_all(git_dir.join("rebase-merge")).expect("create rebase-merge");
        assert_eq!(
            detect_repository_operation_in_git_dir(git_dir),
            RepositoryOperation::Rebase
        );
        fs::remove_dir_all(git_dir.join("rebase-merge")).expect("remove rebase-merge");

        // `git am` creates rebase-apply/applying, which is not a rebase.
        fs::create_dir_all(git_dir.join("rebase-apply")).expect("create rebase-apply");
        fs::write(git_dir.join("rebase-apply").join("applying"), "").expect("write applying");
        assert_eq!(
            detect_repository_operation_in_git_dir(git_dir),
            RepositoryOperation::None
        );
        fs::remove_file(git_dir.join("rebase-apply").join("applying")).expect("remove applying");
        fs::write(git_dir.join("rebase-apply").join("rebasing"), "").expect("write rebasing");
        assert_eq!(
            detect_repository_operation_in_git_dir(git_dir),
            RepositoryOperation::Rebase
        );
        fs::remove_dir_all(git_dir.join("rebase-apply")).expect("remove rebase-apply");

        // Multi-commit cherry-pick sequence without CHERRY_PICK_HEAD vs revert sequence.
        fs::create_dir_all(git_dir.join("sequencer")).expect("create sequencer");
        fs::write(
            git_dir.join("sequencer").join("todo"),
            "revert 1111111111111111111111111111111111111111 # old\n",
        )
        .expect("write revert todo");
        assert_eq!(
            detect_repository_operation_in_git_dir(git_dir),
            RepositoryOperation::None
        );

        fs::write(
            git_dir.join("sequencer").join("todo"),
            b"# comment\npick 2222222222222222222222222222222222222222 # caf\xe9\n",
        )
        .expect("write pick todo");
        assert_eq!(
            detect_repository_operation_in_git_dir(git_dir),
            RepositoryOperation::CherryPick
        );
    }

    #[test]
    fn integration_reads_staged_unstaged_renamed_and_untracked_files_and_ignores_index_lock() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "tracked.txt", "line1\n", "initial");
        commit_file(
            &runner,
            &repo_dir,
            "rename_me.txt",
            "same content\n",
            "add rename_me",
        );
        fs::write(repo_dir.join(".gitignore"), "*.ignored\nignored-dir/\n")
            .expect("write gitignore");
        git_run(&runner, &repo_dir, ["add", ".gitignore"]);
        git_run(&runner, &repo_dir, ["commit", "-m", "gitignore"]);

        // Clean repository has zero entries and operation None.
        let clean = read_working_copy_status(&runner, &repo_dir).expect("clean status");
        assert_eq!(
            clean,
            WorkingCopyStatus {
                entries: Vec::new(),
                changed_file_count: 0,
                operation: RepositoryOperation::None,
                operation_identity: None,
                can_skip_operation: false,
                stash_apply: None,
            }
        );

        // Create staged + unstaged (partially staged) + rename + nested untracked + ignored.
        fs::write(repo_dir.join("tracked.txt"), "staged line\n").expect("write staged");
        git_run(&runner, &repo_dir, ["add", "tracked.txt"]);
        fs::write(repo_dir.join("tracked.txt"), "unstaged line\n").expect("write unstaged");

        git_run(&runner, &repo_dir, ["mv", "rename_me.txt", "renamed.txt"]);

        fs::create_dir_all(repo_dir.join("nested/dir")).expect("mkdir nested");
        fs::write(repo_dir.join("nested/dir/one.txt"), "1\n").expect("write one");
        fs::write(repo_dir.join("nested/dir/two.txt"), "2\n").expect("write two");
        fs::write(repo_dir.join("secret.ignored"), "ignored\n").expect("write ignored");
        fs::create_dir_all(repo_dir.join("ignored-dir")).expect("mkdir ignored-dir");
        fs::write(repo_dir.join("ignored-dir/skip.txt"), "skip\n").expect("write ignored-dir");

        // Hold index.lock on disk while reading: GIT_OPTIONAL_LOCKS=0 must succeed.
        let index_lock = repo_dir.join(".git/index.lock");
        fs::write(&index_lock, "locked").expect("create index.lock");
        let status = read_working_copy_status(&runner, &repo_dir).expect("status while locked");
        fs::remove_file(&index_lock).expect("remove index.lock");

        assert_eq!(status.operation, RepositoryOperation::None);
        assert!(!status.can_skip_operation);
        // tracked.txt (1), renamed.txt (1), nested/dir/one.txt (1), nested/dir/two.txt (1).
        assert_eq!(status.changed_file_count, 4);
        assert!(
            !status
                .entries
                .iter()
                .any(|entry| entry.path.contains("ignored"))
        );

        assert!(status.entries.iter().any(|entry| {
            entry.path == "tracked.txt"
                && entry.side == WorkingCopySide::Staged
                && entry.change_type == WorkingCopyChangeType::Modified
        }));
        assert!(status.entries.iter().any(|entry| {
            entry.path == "tracked.txt"
                && entry.side == WorkingCopySide::Unstaged
                && entry.change_type == WorkingCopyChangeType::Modified
        }));
        assert!(status.entries.iter().any(|entry| {
            entry.path == "renamed.txt"
                && entry.old_path.as_deref() == Some("rename_me.txt")
                && entry.side == WorkingCopySide::Staged
                && entry.change_type == WorkingCopyChangeType::Renamed
        }));
        assert!(status.entries.iter().any(|entry| {
            entry.path == "nested/dir/one.txt"
                && entry.side == WorkingCopySide::Unstaged
                && entry.change_type == WorkingCopyChangeType::Untracked
        }));
        assert!(status.entries.iter().any(|entry| {
            entry.path == "nested/dir/two.txt"
                && entry.side == WorkingCopySide::Unstaged
                && entry.change_type == WorkingCopyChangeType::Untracked
        }));
    }

    #[test]
    fn integration_detects_merge_rebase_and_cherry_pick_conflicts_and_worktree_ops() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "shared.txt", "base\n", "base");
        git_run(&runner, &repo_dir, ["checkout", "-b", "topic"]);
        commit_file(&runner, &repo_dir, "shared.txt", "topic\n", "topic change");
        let topic_sha = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "shared.txt", "main\n", "main change");

        // 1. Merge conflict.
        let merge_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("run merge");
        assert!(!merge_out.success);
        let merge_status = read_working_copy_status(&runner, &repo_dir).expect("merge status");
        assert_eq!(merge_status.operation, RepositoryOperation::Merge);
        assert_eq!(merge_status.changed_file_count, 1);
        assert_eq!(
            merge_status.entries,
            vec![WorkingCopyEntry {
                path: "shared.txt".to_owned(),
                old_path: None,
                path_bytes: b"shared.txt".to_vec(),
                old_path_bytes: None,
                change_type: WorkingCopyChangeType::Conflicted,
                side: WorkingCopySide::Unstaged,
                conflicted: true,
            }]
        );
        git_run(&runner, &repo_dir, ["merge", "--abort"]);

        // 2. Cherry-pick conflict.
        let cp_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["cherry-pick", &topic_sha])
            .expect("run cherry-pick");
        assert!(!cp_out.success);
        let cp_status = read_working_copy_status(&runner, &repo_dir).expect("cherry-pick status");
        assert_eq!(cp_status.operation, RepositoryOperation::CherryPick);
        assert!(cp_status.entries.iter().any(|entry| entry.conflicted));
        git_run(&runner, &repo_dir, ["cherry-pick", "--abort"]);

        // 3. Rebase conflict inside a linked worktree (tests worktree-local git dir).
        let wt_dir = temp.path().join("wt-topic");
        git_run(
            &runner,
            &repo_dir,
            ["worktree", "add", &wt_dir.to_string_lossy(), "topic"],
        );
        let rebase_out = runner
            .run_git_output(&wt_dir, GitRunMode::Mutation, ["rebase", "main"])
            .expect("run rebase");
        assert!(!rebase_out.success);

        let wt_status = read_working_copy_status(&runner, &wt_dir).expect("wt rebase status");
        assert_eq!(wt_status.operation, RepositoryOperation::Rebase);
        assert!(wt_status.entries.iter().any(|entry| entry.conflicted));

        let main_status = read_working_copy_status(&runner, &repo_dir).expect("main status");
        assert_eq!(main_status.operation, RepositoryOperation::None);
    }

    #[test]
    fn integration_handles_unborn_repository_with_staged_and_untracked_files() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("empty");
        init_repo(&runner, &repo_dir);

        fs::write(repo_dir.join("staged.txt"), "s\n").expect("write staged");
        git_run(&runner, &repo_dir, ["add", "staged.txt"]);
        let unusual = PathBuf::from(OsString::from_vec(b"untracked space.txt".to_vec()));
        fs::write(repo_dir.join(unusual), "u\n").expect("write untracked");

        let status = read_working_copy_status(&runner, &repo_dir).expect("unborn status");
        assert_eq!(status.operation, RepositoryOperation::None);
        assert!(!status.can_skip_operation);
        assert_eq!(status.changed_file_count, 2);
        assert_eq!(status.entries.len(), 2);
        assert!(status.entries.iter().any(|entry| {
            entry.path == "staged.txt"
                && entry.side == WorkingCopySide::Staged
                && entry.change_type == WorkingCopyChangeType::Added
        }));
        assert!(status.entries.iter().any(|entry| {
            entry.path == "untracked space.txt"
                && entry.side == WorkingCopySide::Unstaged
                && entry.change_type == WorkingCopyChangeType::Untracked
        }));
    }

    #[test]
    fn integration_detects_can_skip_operation_across_merge_rebase_and_cherry_pick() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "shared.txt", "base\n", "base");
        git_run(&runner, &repo_dir, ["checkout", "-b", "topic"]);
        commit_file(&runner, &repo_dir, "shared.txt", "topic\n", "topic change");
        let topic_sha = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "shared.txt", "main\n", "main change");

        // 1. Merge conflict resolved to current -> still never skippable.
        let merge_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("run merge");
        assert!(!merge_out.success);
        let merge_conflicted =
            read_working_copy_status(&runner, &repo_dir).expect("merge conflicted");
        assert!(!merge_conflicted.can_skip_operation);
        fs::write(repo_dir.join("shared.txt"), "main\n").expect("resolve merge to current");
        git_run(&runner, &repo_dir, ["add", "shared.txt"]);
        let merge_resolved = read_working_copy_status(&runner, &repo_dir).expect("merge resolved");
        assert_eq!(merge_resolved.operation, RepositoryOperation::Merge);
        assert!(!merge_resolved.can_skip_operation);
        git_run(&runner, &repo_dir, ["merge", "--abort"]);

        // 2. Cherry-pick conflict: conflicted -> false, resolved with diff -> false, resolved empty -> true.
        let cp_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["cherry-pick", &topic_sha])
            .expect("run cherry-pick");
        assert!(!cp_out.success);
        let cp_conflicted = read_working_copy_status(&runner, &repo_dir).expect("cp conflicted");
        assert!(!cp_conflicted.can_skip_operation);

        fs::write(repo_dir.join("shared.txt"), "custom\n").expect("resolve cp with diff");
        git_run(&runner, &repo_dir, ["add", "shared.txt"]);
        let cp_with_changes =
            read_working_copy_status(&runner, &repo_dir).expect("cp with changes");
        assert!(!cp_with_changes.can_skip_operation);

        fs::write(repo_dir.join("shared.txt"), "main\n").expect("resolve cp empty");
        git_run(&runner, &repo_dir, ["add", "shared.txt"]);
        let cp_empty = read_working_copy_status(&runner, &repo_dir).expect("cp empty");
        assert_eq!(cp_empty.operation, RepositoryOperation::CherryPick);
        assert!(cp_empty.can_skip_operation);
        git_run(&runner, &repo_dir, ["cherry-pick", "--abort"]);

        // 3. Rebase conflict: conflicted -> false, resolved with diff -> false, resolved empty -> true.
        git_run(&runner, &repo_dir, ["checkout", "topic"]);
        let rebase_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["rebase", "main"])
            .expect("run rebase");
        assert!(!rebase_out.success);
        let rebase_conflicted =
            read_working_copy_status(&runner, &repo_dir).expect("rebase conflicted");
        assert!(!rebase_conflicted.can_skip_operation);

        fs::write(repo_dir.join("shared.txt"), "custom\n").expect("resolve rebase with diff");
        git_run(&runner, &repo_dir, ["add", "shared.txt"]);
        let rebase_with_changes =
            read_working_copy_status(&runner, &repo_dir).expect("rebase with changes");
        assert!(!rebase_with_changes.can_skip_operation);

        fs::write(repo_dir.join("shared.txt"), "main\n").expect("resolve rebase empty");
        git_run(&runner, &repo_dir, ["add", "shared.txt"]);
        let rebase_empty = read_working_copy_status(&runner, &repo_dir).expect("rebase empty");
        assert_eq!(rebase_empty.operation, RepositoryOperation::Rebase);
        assert!(rebase_empty.operation_identity.is_some());
        assert!(rebase_empty.can_skip_operation);

        // Untracked files do not block skip, while tracked unstaged edits MUST block skip.
        fs::write(repo_dir.join("notes.untracked"), "keep\n").expect("write untracked");
        let with_untracked =
            read_working_copy_status(&runner, &repo_dir).expect("rebase with untracked");
        assert!(with_untracked.can_skip_operation);
        fs::remove_file(repo_dir.join("notes.untracked")).expect("remove untracked");

        fs::write(repo_dir.join("shared.txt"), "unstaged local edit\n")
            .expect("write tracked unstaged edit");
        let with_tracked_edit =
            read_working_copy_status(&runner, &repo_dir).expect("rebase with tracked edit");
        assert!(!with_tracked_edit.can_skip_operation);
        git_run(&runner, &repo_dir, ["restore", "--worktree", "shared.txt"]);

        // `rebase-merge/amend` (from interactive `edit`) is never skippable.
        fs::write(repo_dir.join(".git/rebase-merge/amend"), "deadbeef\n").expect("write amend");
        let rebase_amend = read_working_copy_status(&runner, &repo_dir).expect("rebase amend");
        assert!(!rebase_amend.can_skip_operation);
        fs::remove_file(repo_dir.join(".git/rebase-merge/amend")).expect("remove amend");

        // Missing `stopped-sha` (e.g. `break`) is never skippable.
        fs::remove_file(repo_dir.join(".git/rebase-merge/stopped-sha"))
            .expect("remove stopped-sha");
        let rebase_break = read_working_copy_status(&runner, &repo_dir).expect("rebase break");
        assert!(!rebase_break.can_skip_operation);
    }

    #[test]
    fn integration_blocks_skip_on_assume_unchanged_and_changes_identity_on_restart() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "shared.txt", "base\n", "base");
        commit_file(&runner, &repo_dir, "ignored-edit.txt", "clean\n", "second");
        git_run(&runner, &repo_dir, ["checkout", "-b", "topic", "HEAD~1"]);
        commit_file(&runner, &repo_dir, "shared.txt", "topic\n", "topic change");
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "shared.txt", "main\n", "main change");

        // 1. Restarting the same merge must produce a distinct operation_identity.
        let merge_1 = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("merge 1");
        assert!(!merge_1.success);
        let id_1 = read_working_copy_status(&runner, &repo_dir)
            .expect("status 1")
            .operation_identity;
        git_run(&runner, &repo_dir, ["merge", "--abort"]);
        let merge_2 = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("merge 2");
        assert!(!merge_2.success);
        let id_2 = read_working_copy_status(&runner, &repo_dir)
            .expect("status 2")
            .operation_identity;
        assert_ne!(id_1, id_2);
        git_run(&runner, &repo_dir, ["merge", "--abort"]);

        // 2. Empty rebase stop + tracked `--assume-unchanged` edit MUST block Skip.
        git_run(&runner, &repo_dir, ["checkout", "topic"]);
        let rebase_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["rebase", "main"])
            .expect("rebase");
        assert!(!rebase_out.success);
        fs::write(repo_dir.join("shared.txt"), "main\n").expect("resolve empty");
        git_run(&runner, &repo_dir, ["add", "shared.txt"]);
        assert!(
            read_working_copy_status(&runner, &repo_dir)
                .expect("clean empty rebase")
                .can_skip_operation
        );

        git_run(
            &runner,
            &repo_dir,
            ["update-index", "--assume-unchanged", "ignored-edit.txt"],
        );
        fs::write(repo_dir.join("ignored-edit.txt"), "local dirty\n").expect("edit assumed");
        let with_assumed = read_working_copy_status(&runner, &repo_dir).expect("assumed");
        assert!(!with_assumed.can_skip_operation);
    }
}
