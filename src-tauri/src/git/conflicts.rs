use std::collections::BTreeSet;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};

use rustix::fs::{
    AtFlags, FileType, Mode, OFlags, mkdirat, open, openat, readlinkat, renameat, statat, unlinkat,
};
use rustix::io::Errno;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass};
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::git::status::{RepositoryOperation, detect_repository_operation_in_git_dir};

const MAX_CONFLICT_TEXT_BYTES: usize = 8 * 1024 * 1024;
const MAX_CONFLICT_TEXT_LINES: usize = 20_000;
const MAX_VERSION_HASH_BYTES: u64 = 16 * 1024 * 1024;
const MAX_MYERS_DIFF_STEPS: usize = 2048;

/// Reasons a two-sided conflict is shown with whole-file choices instead of
/// the three-pane text editor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ConflictWholeFileReason {
    Binary,
    NonUtf8,
    UnsupportedFilter,
    Gitlink,
    SpecialMode,
    TooLarge,
}

/// D18 side labels naming the branch or commit each conflict side comes from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConflictSideLabels {
    pub current_label: String,
    pub incoming_label: String,
}

/// Classification of one aligned segment across the three conflict panes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ConflictSegmentKind {
    Unchanged,
    AutoMergedCurrent,
    AutoMergedIncoming,
    AutoMergedBoth,
    Conflict,
}

/// One aligned segment across Current, Result, and Incoming panes (AC-065).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConflictSegment {
    pub kind: ConflictSegmentKind,
    pub block_index: Option<u32>,
    pub current_start_line: u32,
    pub current_lines: Vec<String>,
    pub current_line_endings: Vec<String>,
    pub incoming_start_line: u32,
    pub incoming_lines: Vec<String>,
    pub incoming_line_endings: Vec<String>,
    pub result_lines: Vec<String>,
    pub result_line_endings: Vec<String>,
}

/// Default line ending style used when inserting newly typed lines.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ConflictLineEnding {
    Lf,
    Crlf,
}

/// Content representation of a conflicted file derived from index stages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ConflictFileContent {
    #[serde(rename_all = "camelCase")]
    Text {
        segments: Vec<ConflictSegment>,
        conflict_count: u32,
        line_ending: ConflictLineEnding,
    },
    #[serde(rename_all = "camelCase")]
    WholeFile {
        reason: ConflictWholeFileReason,
        #[ts(type = "number | null")]
        current_size: Option<u64>,
        #[ts(type = "number | null")]
        incoming_size: Option<u64>,
        current_detail: Option<String>,
        incoming_detail: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    DeletedOnOneSide {
        current_present: bool,
        incoming_present: bool,
        current_is_binary: bool,
        incoming_is_binary: bool,
        #[ts(type = "number | null")]
        current_size: Option<u64>,
        #[ts(type = "number | null")]
        incoming_size: Option<u64>,
        current_detail: Option<String>,
        incoming_detail: Option<String>,
    },
}

/// Full conflict payload for one unmerged file in the working copy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    pub path: String,
    pub path_bytes: Vec<u8>,
    pub version: String,
    pub operation: RepositoryOperation,
    pub labels: ConflictSideLabels,
    pub content: ConflictFileContent,
}

/// User resolution submitted to save and stage a conflicted file (AC-067, AC-069).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ConflictResolution {
    #[serde(rename_all = "camelCase")]
    Text {
        content: String,
    },
    KeepCurrent,
    KeepIncoming,
    DeleteFile,
}

/// Outcome returned after resolving and staging one conflicted file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ResolveConflictResult {
    pub path: String,
    pub remaining_conflict_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StageEntry {
    mode: String,
    oid: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct IndexStages {
    base: Option<StageEntry>,
    current: Option<StageEntry>,
    incoming: Option<StageEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DiffHunkSpan {
    a_start: usize,
    a_end: usize,
    b_start: usize,
    b_end: usize,
}

#[derive(Debug, Clone)]
struct RefCandidate {
    short_name: String,
}

/// Reads index stages and D18 operation labels for `path_bytes` without scanning
/// the working-tree file for conflict markers.
pub(crate) fn read_conflict_file(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
) -> Result<ConflictFile, CommandError> {
    validate_conflict_path(path_bytes)?;
    let stages = read_unmerged_stages(runner, repo_path, path_bytes)?;
    if stages.base.is_none() && stages.current.is_none() && stages.incoming.is_none() {
        return Err(CommandError::internal(format!(
            "File `{}` is not conflicted.",
            String::from_utf8_lossy(path_bytes)
        )));
    }

    let git_dir = resolve_git_dir(runner, repo_path)?;
    let operation = detect_repository_operation_in_git_dir(&git_dir);
    let labels = resolve_conflict_side_labels(runner, repo_path, &git_dir, operation)?;
    let version = compute_conflict_version(repo_path, path_bytes, &stages)?;
    let content = build_conflict_content(runner, repo_path, path_bytes, &stages)?;

    Ok(ConflictFile {
        path: String::from_utf8_lossy(path_bytes).into_owned(),
        path_bytes: path_bytes.to_vec(),
        version,
        operation,
        labels,
        content,
    })
}

/// Applies `resolution` to `path_bytes` in `repo_path` and stages the result (AC-067, AC-069).
pub(crate) fn resolve_conflict_file(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
    expected_version: &str,
    resolution: &ConflictResolution,
) -> Result<ResolveConflictResult, CommandError> {
    validate_conflict_path(path_bytes)?;
    let stages = read_unmerged_stages(runner, repo_path, path_bytes)?;
    if stages.base.is_none() && stages.current.is_none() && stages.incoming.is_none() {
        return Err(CommandError::internal(format!(
            "File `{}` is not conflicted.",
            String::from_utf8_lossy(path_bytes)
        )));
    }

    let current_version = compute_conflict_version(repo_path, path_bytes, &stages)?;
    if current_version != expected_version {
        return Err(CommandError::internal(format!(
            "Conflict `{}` changed on disk or in Git since it was loaded. Reload the file before saving.",
            String::from_utf8_lossy(path_bytes)
        )));
    }

    if let Some(lock_path) = runner.detect_index_lock(repo_path) {
        return Err(CommandError::from_git_failure(
            "git add".to_owned(),
            None,
            b"",
            b"",
            FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            },
        ));
    }

    match resolution {
        ConflictResolution::Text { content } => {
            let (Some(current), Some(incoming)) = (&stages.current, &stages.incoming) else {
                return Err(CommandError::internal(format!(
                    "Cannot save text resolution for `{}` because one side was deleted.",
                    String::from_utf8_lossy(path_bytes)
                )));
            };
            if !is_regular_file_mode(&current.mode) || !is_regular_file_mode(&incoming.mode) {
                return Err(CommandError::internal(format!(
                    "Cannot save text resolution for non-regular file `{}`.",
                    String::from_utf8_lossy(path_bytes)
                )));
            }
            let attrs = read_path_attributes(runner, repo_path, path_bytes)?;
            if attrs.has_unsupported_filter {
                return Err(CommandError::internal(format!(
                    "Cannot save text resolution for `{}` because Git attributes specify a filter or ident keyword expansion.",
                    String::from_utf8_lossy(path_bytes)
                )));
            }
            let worktree_bytes =
                materialize_filtered_worktree_bytes(runner, repo_path, path_bytes, content)?;
            write_confined_worktree_file(repo_path, path_bytes, &worktree_bytes, &current.mode)?;
            stage_single_path(runner, repo_path, path_bytes)?;
        }
        ConflictResolution::KeepCurrent => {
            let Some(current) = &stages.current else {
                return Err(CommandError::internal(format!(
                    "Cannot keep current version of `{}` because it is absent on the current side.",
                    String::from_utf8_lossy(path_bytes)
                )));
            };
            resolve_with_stage_side(runner, repo_path, path_bytes, "--ours", current)?;
        }
        ConflictResolution::KeepIncoming => {
            let Some(incoming) = &stages.incoming else {
                return Err(CommandError::internal(format!(
                    "Cannot keep incoming version of `{}` because it is absent on the incoming side.",
                    String::from_utf8_lossy(path_bytes)
                )));
            };
            resolve_with_stage_side(runner, repo_path, path_bytes, "--theirs", incoming)?;
        }
        ConflictResolution::DeleteFile => {
            if stages.current.is_some() && stages.incoming.is_some() {
                return Err(CommandError::internal(format!(
                    "Cannot delete `{}` because both sides contain the file.",
                    String::from_utf8_lossy(path_bytes)
                )));
            }
            let args = [
                OsString::from("--literal-pathspecs"),
                OsString::from("rm"),
                OsString::from("-f"),
                OsString::from("--"),
                OsStr::from_bytes(path_bytes).to_os_string(),
            ];
            runner.run_git(repo_path, GitRunMode::Mutation, args)?;
        }
    }

    let remaining_conflict_count = count_remaining_conflicts(runner, repo_path)?;
    Ok(ResolveConflictResult {
        path: String::from_utf8_lossy(path_bytes).into_owned(),
        remaining_conflict_count,
    })
}

fn validate_conflict_path(path_bytes: &[u8]) -> Result<(), CommandError> {
    if path_bytes.is_empty() {
        return Err(CommandError::internal(
            "Conflict file path cannot be empty.",
        ));
    }
    if path_bytes.contains(&0u8) {
        return Err(CommandError::internal(
            "Conflict file path cannot contain NUL bytes.",
        ));
    }
    if path_bytes.ends_with(b"/")
        || path_bytes.starts_with(b"/")
        || path_bytes.windows(2).any(|pair| pair == b"//")
    {
        return Err(CommandError::internal(format!(
            "Invalid conflict path `{}`.",
            String::from_utf8_lossy(path_bytes)
        )));
    }

    let path = Path::new(OsStr::from_bytes(path_bytes));
    let mut components = path.components();
    let Some(first) = components.next() else {
        return Err(CommandError::internal(
            "Conflict file path cannot be empty.",
        ));
    };
    if !matches!(first, Component::Normal(_))
        || first
            .as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(".git")
    {
        return Err(CommandError::internal(format!(
            "Invalid conflict file path `{}`.",
            String::from_utf8_lossy(path_bytes)
        )));
    }
    for component in components {
        if !matches!(component, Component::Normal(_)) {
            return Err(CommandError::internal(format!(
                "Invalid conflict file path `{}`.",
                String::from_utf8_lossy(path_bytes)
            )));
        }
    }
    Ok(())
}

fn resolve_git_dir(runner: &ProcessRunner, repo_path: &Path) -> Result<PathBuf, CommandError> {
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

fn read_unmerged_stages(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
) -> Result<IndexStages, CommandError> {
    let args = [
        OsString::from("--literal-pathspecs"),
        OsString::from("ls-files"),
        OsString::from("--unmerged"),
        OsString::from("-z"),
        OsString::from("--"),
        OsStr::from_bytes(path_bytes).to_os_string(),
    ];
    let output = runner.run_git(repo_path, GitRunMode::Read, args)?;
    parse_unmerged_stages(&output.stdout, path_bytes)
}

fn parse_unmerged_stages(stdout: &[u8], target_path: &[u8]) -> Result<IndexStages, CommandError> {
    let mut stages = IndexStages::default();
    for record in stdout.split(|&byte| byte == b'\0') {
        if record.is_empty() {
            continue;
        }
        let Some(tab_pos) = record.iter().position(|&byte| byte == b'\t') else {
            return Err(CommandError::internal(format!(
                "Malformed `git ls-files --unmerged` record: `{}`",
                String::from_utf8_lossy(record)
            )));
        };
        let meta_bytes = &record[..tab_pos];
        let record_path = &record[tab_pos + 1..];
        if record_path != target_path {
            continue;
        }
        let meta = std::str::from_utf8(meta_bytes).map_err(|_| {
            CommandError::internal("Non-UTF-8 stage metadata in `git ls-files --unmerged`.")
        })?;
        let mut parts = meta.split_ascii_whitespace();
        let (Some(mode), Some(oid), Some(stage), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(CommandError::internal(format!(
                "Unexpected stage metadata `{meta}` in `git ls-files --unmerged`."
            )));
        };
        let entry = StageEntry {
            mode: mode.to_owned(),
            oid: oid.to_owned(),
        };
        match stage {
            "1" => stages.base = Some(entry),
            "2" => stages.current = Some(entry),
            "3" => stages.incoming = Some(entry),
            other => {
                return Err(CommandError::internal(format!(
                    "Unexpected index stage `{other}` for `{}`.",
                    String::from_utf8_lossy(target_path)
                )));
            }
        }
    }
    Ok(stages)
}

fn count_remaining_conflicts(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<u32, CommandError> {
    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["ls-files", "--unmerged", "-z"],
    )?;
    let mut paths = BTreeSet::new();
    for record in output.stdout.split(|&byte| byte == b'\0') {
        if record.is_empty() {
            continue;
        }
        if let Some(tab_pos) = record.iter().position(|&byte| byte == b'\t') {
            paths.insert(&record[tab_pos + 1..]);
        }
    }
    Ok(u32::try_from(paths.len()).unwrap_or(u32::MAX))
}

struct PathAttributes {
    is_binary: bool,
    has_unsupported_filter: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TextLine {
    text: String,
    ending: String,
}

enum WorktreeParentLookup {
    Dir(std::os::fd::OwnedFd),
    Missing,
    BlockedAncestor,
}

fn fnv1a_pair(bytes: &[u8]) -> (u64, u64) {
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325;
    let mut h2: u64 = 0x1000_0000_01b3_1999;
    for &byte in bytes {
        h1 ^= u64::from(byte);
        h1 = h1.wrapping_mul(0x0100_0000_01b3);
        h2 = h2.wrapping_mul(0x0100_0000_01b3) ^ u64::from(byte);
    }
    (h1, h2)
}

fn split_validated_parent_and_leaf(path_bytes: &[u8]) -> Result<(Vec<&[u8]>, &[u8]), CommandError> {
    let mut parts: Vec<&[u8]> = path_bytes
        .split(|&byte| byte == b'/')
        .filter(|part| !part.is_empty())
        .collect();
    let Some(file_name) = parts.pop() else {
        return Err(CommandError::internal("Conflict path cannot be empty."));
    };
    Ok((parts, file_name))
}

fn open_worktree_parent_nofollow(
    repo_path: &Path,
    parent_parts: &[&[u8]],
    create_missing: bool,
) -> Result<WorktreeParentLookup, CommandError> {
    let mut dir_fd = open(
        repo_path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|error| {
        CommandError::internal(format!(
            "Failed to open repository worktree `{}`: {error}",
            repo_path.display()
        ))
    })?;

    for part in parent_parts {
        let part_os = OsStr::from_bytes(part);
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        match openat(&dir_fd, part_os, flags, Mode::empty()) {
            Ok(next_fd) => dir_fd = next_fd,
            Err(Errno::NOENT) if !create_missing => return Ok(WorktreeParentLookup::Missing),
            Err(Errno::NOENT) => {
                match mkdirat(&dir_fd, part_os, Mode::from_raw_mode(0o755)) {
                    Ok(()) | Err(Errno::EXIST) => {}
                    Err(error) => {
                        return Err(CommandError::internal(format!(
                            "Failed to create directory `{}` inside worktree: {error}",
                            String::from_utf8_lossy(part)
                        )));
                    }
                }
                dir_fd = openat(&dir_fd, part_os, flags, Mode::empty()).map_err(|error| {
                    CommandError::internal(format!(
                        "Refusing to traverse unsafe parent directory `{}`: {error}",
                        String::from_utf8_lossy(part)
                    ))
                })?;
            }
            Err(Errno::LOOP | Errno::NOTDIR) if !create_missing => {
                return Ok(WorktreeParentLookup::BlockedAncestor);
            }
            Err(Errno::LOOP | Errno::NOTDIR) => {
                return Err(CommandError::internal(format!(
                    "Refusing to write through non-directory or symlink ancestor `{}`.",
                    String::from_utf8_lossy(part)
                )));
            }
            Err(error) => {
                return Err(CommandError::internal(format!(
                    "Failed to open directory `{}` inside worktree: {error}",
                    String::from_utf8_lossy(part)
                )));
            }
        }
    }

    Ok(WorktreeParentLookup::Dir(dir_fd))
}

fn format_stage_token(entry: Option<&StageEntry>) -> String {
    match entry {
        Some(stage) => format!("{}:{}", stage.mode, stage.oid),
        None => "-".to_owned(),
    }
}

fn compute_conflict_version(
    repo_path: &Path,
    path_bytes: &[u8],
    stages: &IndexStages,
) -> Result<String, CommandError> {
    let stage_token = format!(
        "b={}|c={}|i={}",
        format_stage_token(stages.base.as_ref()),
        format_stage_token(stages.current.as_ref()),
        format_stage_token(stages.incoming.as_ref())
    );
    let (parent_parts, file_name) = split_validated_parent_and_leaf(path_bytes)?;
    let wt_token = match open_worktree_parent_nofollow(repo_path, &parent_parts, false)? {
        WorktreeParentLookup::Missing => "wt=missing".to_owned(),
        WorktreeParentLookup::BlockedAncestor => "wt=blocked_ancestor".to_owned(),
        WorktreeParentLookup::Dir(parent_fd) => {
            let leaf_os = OsStr::from_bytes(file_name);
            match statat(&parent_fd, leaf_os, AtFlags::SYMLINK_NOFOLLOW) {
                Err(Errno::NOENT) => "wt=missing".to_owned(),
                Err(error) => {
                    return Err(CommandError::internal(format!(
                        "Failed to inspect working file `{}`: {error}",
                        String::from_utf8_lossy(path_bytes)
                    )));
                }
                Ok(stat) => match FileType::from_raw_mode(stat.st_mode) {
                    FileType::RegularFile => {
                        let len = u64::try_from(stat.st_size).unwrap_or(0);
                        if len <= MAX_VERSION_HASH_BYTES {
                            let fd = openat(
                                &parent_fd,
                                leaf_os,
                                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                                Mode::empty(),
                            )
                            .map_err(|error| {
                                CommandError::internal(format!(
                                    "Failed to open working file `{}`: {error}",
                                    String::from_utf8_lossy(path_bytes)
                                ))
                            })?;
                            let mut file = std::fs::File::from(fd);
                            let mut buf = Vec::with_capacity(usize::try_from(len).unwrap_or(0));
                            file.read_to_end(&mut buf).map_err(|error| {
                                CommandError::internal(format!(
                                    "Failed to read working file `{}`: {error}",
                                    String::from_utf8_lossy(path_bytes)
                                ))
                            })?;
                            let (h1, h2) = fnv1a_pair(&buf);
                            format!("wt=file:{}:{h1:016x}:{h2:016x}", buf.len())
                        } else {
                            format!("wt=large:{len}:{}:{}", stat.st_mtime, stat.st_mtime_nsec)
                        }
                    }
                    FileType::Symlink => {
                        let target =
                            readlinkat(&parent_fd, leaf_os, Vec::new()).map_err(|error| {
                                CommandError::internal(format!(
                                    "Failed to read symlink `{}`: {error}",
                                    String::from_utf8_lossy(path_bytes)
                                ))
                            })?;
                        let target_bytes = target.as_bytes();
                        let (h1, h2) = fnv1a_pair(target_bytes);
                        format!("wt=symlink:{}:{h1:016x}:{h2:016x}", target_bytes.len())
                    }
                    FileType::Directory => "wt=dir".to_owned(),
                    _ => "wt=other".to_owned(),
                },
            }
        }
    };

    Ok(format!("v1|{stage_token}|{wt_token}"))
}

fn materialize_filtered_worktree_bytes(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
    content: &str,
) -> Result<Vec<u8>, CommandError> {
    let hashed = runner.run_git_output_with_stdin(
        repo_path,
        GitRunMode::Mutation,
        ["hash-object", "-w", "--stdin"],
        content.as_bytes(),
    )?;
    if !hashed.success {
        return Err(CommandError::from_git_failure(
            hashed.command,
            hashed.exit_code,
            &hashed.stdout,
            &hashed.stderr,
            FailureClass::Other,
        ));
    }
    let oid = String::from_utf8_lossy(&hashed.stdout).trim().to_owned();
    if oid.is_empty() {
        return Err(CommandError::internal(
            "Git `hash-object` returned an empty object ID.",
        ));
    }
    let mut path_arg = OsString::from("--path=");
    path_arg.push(OsStr::from_bytes(path_bytes));
    let filtered = runner.run_git(
        repo_path,
        GitRunMode::Read,
        [
            OsStr::new("cat-file"),
            OsStr::new("--filters"),
            path_arg.as_os_str(),
            OsStr::new(&oid),
        ],
    )?;
    Ok(filtered.stdout)
}

fn resolve_with_stage_side(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
    side_flag: &str,
    entry: &StageEntry,
) -> Result<(), CommandError> {
    if entry.mode == "160000" {
        return update_index_cacheinfo(runner, repo_path, &entry.mode, &entry.oid, path_bytes);
    }

    let checkout_args = [
        OsString::from("--literal-pathspecs"),
        OsString::from("checkout"),
        OsString::from(side_flag),
        OsString::from("--"),
        OsStr::from_bytes(path_bytes).to_os_string(),
    ];
    runner.run_git(repo_path, GitRunMode::Mutation, checkout_args)?;
    update_index_cacheinfo(runner, repo_path, &entry.mode, &entry.oid, path_bytes)
}

fn update_index_cacheinfo(
    runner: &ProcessRunner,
    repo_path: &Path,
    mode: &str,
    oid: &str,
    path_bytes: &[u8],
) -> Result<(), CommandError> {
    runner.run_git(
        repo_path,
        GitRunMode::Mutation,
        [
            OsStr::new("--literal-pathspecs"),
            OsStr::new("update-index"),
            OsStr::new("--cacheinfo"),
            OsStr::new(mode),
            OsStr::new(oid),
            OsStr::from_bytes(path_bytes),
        ],
    )?;
    Ok(())
}

fn stage_single_path(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
) -> Result<(), CommandError> {
    let add_args = [
        OsString::from("--literal-pathspecs"),
        OsString::from("add"),
        OsString::from("--"),
        OsStr::from_bytes(path_bytes).to_os_string(),
    ];
    runner.run_git(repo_path, GitRunMode::Mutation, add_args)?;
    Ok(())
}

fn write_confined_worktree_file(
    repo_path: &Path,
    path_bytes: &[u8],
    bytes: &[u8],
    target_mode: &str,
) -> Result<(), CommandError> {
    let (parent_parts, file_name) = split_validated_parent_and_leaf(path_bytes)?;
    let WorktreeParentLookup::Dir(parent_fd) =
        open_worktree_parent_nofollow(repo_path, &parent_parts, true)?
    else {
        return Err(CommandError::internal(format!(
            "Failed to resolve safe worktree parent for `{}`.",
            String::from_utf8_lossy(path_bytes)
        )));
    };

    let leaf_os = OsStr::from_bytes(file_name);
    let existing_mode = match statat(&parent_fd, leaf_os, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => {
            if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
                return Err(CommandError::internal(format!(
                    "Cannot write resolved file `{}` because the destination is not a regular file.",
                    String::from_utf8_lossy(path_bytes)
                )));
            }
            Some(stat.st_mode & 0o777)
        }
        Err(Errno::NOENT) => None,
        Err(error) => {
            return Err(CommandError::internal(format!(
                "Failed to inspect `{}` before saving resolution: {error}",
                String::from_utf8_lossy(path_bytes)
            )));
        }
    };

    let mode_bits = existing_mode.unwrap_or(if target_mode == "100755" {
        0o755
    } else {
        0o644
    });
    let create_mode = Mode::from_raw_mode(mode_bits);
    let pid = std::process::id();
    let (tmp_name, tmp_fd) = (0_u32..32)
        .find_map(|attempt| {
            let mut candidate = OsString::from(format!(".canopy-tmp-{pid}-{attempt}-"));
            candidate.push(leaf_os);
            match openat(
                &parent_fd,
                &candidate,
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                create_mode,
            ) {
                Ok(fd) => Some(Ok((candidate, fd))),
                Err(Errno::EXIST) => None,
                Err(error) => Some(Err(CommandError::internal(format!(
                    "Failed to create temporary file for `{}` inside worktree: {error}",
                    String::from_utf8_lossy(path_bytes)
                )))),
            }
        })
        .ok_or_else(|| {
            CommandError::internal(format!(
                "Failed to allocate unique temporary filename for `{}`.",
                String::from_utf8_lossy(path_bytes)
            ))
        })??;

    let write_res = {
        let mut file = std::fs::File::from(tmp_fd);
        file.write_all(bytes)
    };
    if let Err(error) = write_res {
        let _ = unlinkat(&parent_fd, &tmp_name, AtFlags::empty());
        return Err(CommandError::internal(format!(
            "Failed to write resolved content to `{}`: {error}",
            String::from_utf8_lossy(path_bytes)
        )));
    }

    if let Err(error) = renameat(&parent_fd, &tmp_name, &parent_fd, leaf_os) {
        let _ = unlinkat(&parent_fd, &tmp_name, AtFlags::empty());
        return Err(CommandError::internal(format!(
            "Failed to atomically replace `{}`: {error}",
            String::from_utf8_lossy(path_bytes)
        )));
    }
    Ok(())
}

fn is_regular_file_mode(mode: &str) -> bool {
    mode == "100644" || mode == "100755"
}

struct SideInspection {
    is_binary: bool,
    size: Option<u64>,
    detail: Option<String>,
}

fn short_hex(oid: &str) -> &str {
    oid.get(..7).unwrap_or(oid)
}

fn inspect_conflict_side(
    runner: &ProcessRunner,
    repo_path: &Path,
    entry: &StageEntry,
    path_binary_attr: bool,
) -> Result<SideInspection, CommandError> {
    if entry.mode == "160000" {
        return Ok(SideInspection {
            is_binary: true,
            size: None,
            detail: Some(format!("Submodule commit {}", short_hex(&entry.oid))),
        });
    }
    if !is_regular_file_mode(&entry.mode) {
        let size = read_blob_size(runner, repo_path, &entry.oid)?;
        return Ok(SideInspection {
            is_binary: true,
            size: Some(size),
            detail: Some(format!("File mode {}", entry.mode)),
        });
    }
    let size = read_blob_size(runner, repo_path, &entry.oid)?;
    let is_binary = path_binary_attr || is_blob_binary(runner, repo_path, &entry.oid)?;
    Ok(SideInspection {
        is_binary,
        size: Some(size),
        detail: None,
    })
}

fn build_deleted_on_one_side_content(
    runner: &ProcessRunner,
    repo_path: &Path,
    stages: &IndexStages,
    path_binary_attr: bool,
) -> Result<ConflictFileContent, CommandError> {
    let current = stages
        .current
        .as_ref()
        .map(|entry| inspect_conflict_side(runner, repo_path, entry, path_binary_attr))
        .transpose()?;
    let incoming = stages
        .incoming
        .as_ref()
        .map(|entry| inspect_conflict_side(runner, repo_path, entry, path_binary_attr))
        .transpose()?;
    Ok(ConflictFileContent::DeletedOnOneSide {
        current_present: current.is_some(),
        incoming_present: incoming.is_some(),
        current_is_binary: current.as_ref().is_some_and(|side| side.is_binary),
        incoming_is_binary: incoming.as_ref().is_some_and(|side| side.is_binary),
        current_size: current.as_ref().and_then(|side| side.size),
        incoming_size: incoming.as_ref().and_then(|side| side.size),
        current_detail: current.and_then(|side| side.detail),
        incoming_detail: incoming.and_then(|side| side.detail),
    })
}

fn build_conflict_content(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
    stages: &IndexStages,
) -> Result<ConflictFileContent, CommandError> {
    let attrs = read_path_attributes(runner, repo_path, path_bytes)?;
    let (Some(current), Some(incoming)) = (&stages.current, &stages.incoming) else {
        return build_deleted_on_one_side_content(runner, repo_path, stages, attrs.is_binary);
    };

    if current.mode == "160000" || incoming.mode == "160000" {
        let cur_side = inspect_conflict_side(runner, repo_path, current, attrs.is_binary)?;
        let inc_side = inspect_conflict_side(runner, repo_path, incoming, attrs.is_binary)?;
        return Ok(ConflictFileContent::WholeFile {
            reason: ConflictWholeFileReason::Gitlink,
            current_size: cur_side.size,
            incoming_size: inc_side.size,
            current_detail: cur_side.detail,
            incoming_detail: inc_side.detail,
        });
    }

    if !is_regular_file_mode(&current.mode)
        || !is_regular_file_mode(&incoming.mode)
        || stages
            .base
            .as_ref()
            .is_some_and(|base| !is_regular_file_mode(&base.mode))
    {
        let cur_side = inspect_conflict_side(runner, repo_path, current, attrs.is_binary)?;
        let inc_side = inspect_conflict_side(runner, repo_path, incoming, attrs.is_binary)?;
        return Ok(ConflictFileContent::WholeFile {
            reason: ConflictWholeFileReason::SpecialMode,
            current_size: cur_side.size,
            incoming_size: inc_side.size,
            current_detail: cur_side.detail,
            incoming_detail: inc_side.detail,
        });
    }

    let current_size = read_blob_size(runner, repo_path, &current.oid)?;
    let incoming_size = read_blob_size(runner, repo_path, &incoming.oid)?;

    if attrs.is_binary
        || is_blob_binary(runner, repo_path, &current.oid)?
        || is_blob_binary(runner, repo_path, &incoming.oid)?
        || matches!(
            &stages.base,
            Some(base) if is_blob_binary(runner, repo_path, &base.oid)?
        )
    {
        return Ok(ConflictFileContent::WholeFile {
            reason: ConflictWholeFileReason::Binary,
            current_size: Some(current_size),
            incoming_size: Some(incoming_size),
            current_detail: None,
            incoming_detail: None,
        });
    }

    if attrs.has_unsupported_filter {
        return Ok(ConflictFileContent::WholeFile {
            reason: ConflictWholeFileReason::UnsupportedFilter,
            current_size: Some(current_size),
            incoming_size: Some(incoming_size),
            current_detail: None,
            incoming_detail: None,
        });
    }

    let max_bytes_u64 = u64::try_from(MAX_CONFLICT_TEXT_BYTES).unwrap_or(u64::MAX);
    if current_size > max_bytes_u64
        || incoming_size > max_bytes_u64
        || matches!(
            &stages.base,
            Some(base) if read_blob_size(runner, repo_path, &base.oid)? > max_bytes_u64
        )
    {
        return Ok(ConflictFileContent::WholeFile {
            reason: ConflictWholeFileReason::TooLarge,
            current_size: Some(current_size),
            incoming_size: Some(incoming_size),
            current_detail: None,
            incoming_detail: None,
        });
    }

    build_text_conflict_content(
        runner,
        repo_path,
        stages.base.as_ref(),
        current,
        incoming,
        current_size,
        incoming_size,
    )
}

fn exceeds_line_budget(bytes: &[u8]) -> bool {
    bytes
        .split_inclusive(|&byte| byte == b'\n')
        .nth(MAX_CONFLICT_TEXT_LINES)
        .is_some()
}

fn build_text_conflict_content(
    runner: &ProcessRunner,
    repo_path: &Path,
    base: Option<&StageEntry>,
    current: &StageEntry,
    incoming: &StageEntry,
    current_size: u64,
    incoming_size: u64,
) -> Result<ConflictFileContent, CommandError> {
    let current_bytes = read_blob_bytes(runner, repo_path, &current.oid)?;
    let incoming_bytes = read_blob_bytes(runner, repo_path, &incoming.oid)?;
    let base_bytes = base
        .map(|entry| read_blob_bytes(runner, repo_path, &entry.oid))
        .transpose()?;

    if exceeds_line_budget(&current_bytes)
        || exceeds_line_budget(&incoming_bytes)
        || base_bytes.as_deref().is_some_and(exceeds_line_budget)
    {
        return Ok(ConflictFileContent::WholeFile {
            reason: ConflictWholeFileReason::TooLarge,
            current_size: Some(current_size),
            incoming_size: Some(incoming_size),
            current_detail: None,
            incoming_detail: None,
        });
    }

    let Some((current_lines, cur_default_ending)) = split_validated_utf8_lines(&current_bytes)
    else {
        return Ok(ConflictFileContent::WholeFile {
            reason: ConflictWholeFileReason::NonUtf8,
            current_size: Some(current_size),
            incoming_size: Some(incoming_size),
            current_detail: None,
            incoming_detail: None,
        });
    };
    let Some((incoming_lines, inc_default_ending)) = split_validated_utf8_lines(&incoming_bytes)
    else {
        return Ok(ConflictFileContent::WholeFile {
            reason: ConflictWholeFileReason::NonUtf8,
            current_size: Some(current_size),
            incoming_size: Some(incoming_size),
            current_detail: None,
            incoming_detail: None,
        });
    };
    let base_lines = if let Some(bytes) = base_bytes.as_deref() {
        let Some((parsed, _)) = split_validated_utf8_lines(bytes) else {
            return Ok(ConflictFileContent::WholeFile {
                reason: ConflictWholeFileReason::NonUtf8,
                current_size: Some(current_size),
                incoming_size: Some(incoming_size),
                current_detail: None,
                incoming_detail: None,
            });
        };
        Some(parsed)
    } else {
        None
    };

    if current_lines.len() > MAX_CONFLICT_TEXT_LINES
        || incoming_lines.len() > MAX_CONFLICT_TEXT_LINES
        || base_lines
            .as_ref()
            .is_some_and(|lines| lines.len() > MAX_CONFLICT_TEXT_LINES)
    {
        return Ok(ConflictFileContent::WholeFile {
            reason: ConflictWholeFileReason::TooLarge,
            current_size: Some(current_size),
            incoming_size: Some(incoming_size),
            current_detail: None,
            incoming_detail: None,
        });
    }

    let line_ending = if current_bytes.is_empty() {
        inc_default_ending
    } else {
        cur_default_ending
    };
    let segments = compute_conflict_segments_with_endings(
        base_lines.as_deref(),
        &current_lines,
        &incoming_lines,
    );
    let conflict_count = u32::try_from(
        segments
            .iter()
            .filter(|segment| segment.kind == ConflictSegmentKind::Conflict)
            .count(),
    )
    .unwrap_or(u32::MAX);

    Ok(ConflictFileContent::Text {
        segments,
        conflict_count,
        line_ending,
    })
}

fn read_path_attributes(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
) -> Result<PathAttributes, CommandError> {
    let args = [
        OsString::from("--literal-pathspecs"),
        OsString::from("check-attr"),
        OsString::from("binary"),
        OsString::from("diff"),
        OsString::from("text"),
        OsString::from("filter"),
        OsString::from("ident"),
        OsString::from("-z"),
        OsString::from("--"),
        OsStr::from_bytes(path_bytes).to_os_string(),
    ];
    let output = runner.run_git(repo_path, GitRunMode::Read, args)?;
    let fields: Vec<&[u8]> = output
        .stdout
        .split(|&byte| byte == b'\0')
        .filter(|field| !field.is_empty())
        .collect();
    let mut is_binary = false;
    let mut has_unsupported_filter = false;
    for chunk in fields.as_chunks::<3>().0 {
        let attr = chunk[1];
        let value = chunk[2];
        if (attr == b"binary" && value == b"set") || (attr == b"diff" && value == b"unset") {
            is_binary = true;
        }
        if (attr == b"filter" && value != b"unspecified" && value != b"unset")
            || (attr == b"ident" && value == b"set")
        {
            has_unsupported_filter = true;
        }
    }
    Ok(PathAttributes {
        is_binary,
        has_unsupported_filter,
    })
}

fn read_blob_size(
    runner: &ProcessRunner,
    repo_path: &Path,
    oid: &str,
) -> Result<u64, CommandError> {
    let output = runner.run_git(repo_path, GitRunMode::Read, ["cat-file", "-s", oid])?;
    let text = String::from_utf8_lossy(&output.stdout);
    text.trim().parse::<u64>().map_err(|error| {
        CommandError::internal(format!("Failed to parse blob size for `{oid}`: {error}"))
    })
}

fn is_blob_binary(
    runner: &ProcessRunner,
    repo_path: &Path,
    oid: &str,
) -> Result<bool, CommandError> {
    let capped = runner.run_git_stdout_capped(
        repo_path,
        GitRunMode::Read,
        ["cat-file", "blob", oid],
        8192,
    )?;
    Ok(capped.stdout.contains(&0u8))
}

fn read_blob_bytes(
    runner: &ProcessRunner,
    repo_path: &Path,
    oid: &str,
) -> Result<Vec<u8>, CommandError> {
    let output = runner.run_git(repo_path, GitRunMode::Read, ["cat-file", "blob", oid])?;
    Ok(output.stdout)
}

fn split_validated_utf8_lines(bytes: &[u8]) -> Option<(Vec<TextLine>, ConflictLineEnding)> {
    let text = std::str::from_utf8(bytes).ok()?;
    if text.is_empty() {
        return Some((Vec::new(), ConflictLineEnding::Lf));
    }

    let mut lines = Vec::new();
    let mut lf_count = 0usize;
    let mut crlf_count = 0usize;

    for chunk in text.split_inclusive('\n') {
        if let Some(without_crlf) = chunk.strip_suffix("\r\n") {
            if without_crlf.contains('\r') {
                return None;
            }
            crlf_count += 1;
            lines.push(TextLine {
                text: without_crlf.to_owned(),
                ending: "\r\n".to_owned(),
            });
        } else if let Some(without_lf) = chunk.strip_suffix('\n') {
            if without_lf.contains('\r') {
                return None;
            }
            lf_count += 1;
            lines.push(TextLine {
                text: without_lf.to_owned(),
                ending: "\n".to_owned(),
            });
        } else {
            if chunk.contains('\r') {
                return None;
            }
            lines.push(TextLine {
                text: chunk.to_owned(),
                ending: String::new(),
            });
        }
    }

    let dominant = if crlf_count > 0 && crlf_count >= lf_count {
        ConflictLineEnding::Crlf
    } else {
        ConflictLineEnding::Lf
    };
    Some((lines, dominant))
}

fn resolve_conflict_side_labels(
    runner: &ProcessRunner,
    repo_path: &Path,
    git_dir: &Path,
    operation: RepositoryOperation,
) -> Result<ConflictSideLabels, CommandError> {
    match operation {
        RepositoryOperation::Merge => {
            let head_label = read_head_label(runner, repo_path)?;
            let merge_msg_line = read_first_non_empty_line(&git_dir.join("MERGE_MSG"));
            let incoming_label =
                if let Some(oid) = read_first_non_empty_line(&git_dir.join("MERGE_HEAD")) {
                    let branch_or_tag = resolve_branch_at_oid(
                        runner,
                        repo_path,
                        &oid,
                        None,
                        merge_msg_line.as_deref(),
                    )?;
                    let target = match branch_or_tag {
                        Some(name) => name,
                        None => read_commit_short_and_subject(runner, repo_path, &oid)?,
                    };
                    format!("Incoming ({target})")
                } else {
                    "Incoming".to_owned()
                };
            Ok(ConflictSideLabels {
                current_label: format!("Current ({head_label})"),
                incoming_label,
            })
        }
        RepositoryOperation::Rebase => {
            let head_name_ref = read_first_non_empty_line(&git_dir.join("rebase-merge/head-name"))
                .or_else(|| read_first_non_empty_line(&git_dir.join("rebase-apply/head-name")));
            let onto_oid = read_first_non_empty_line(&git_dir.join("rebase-merge/onto"))
                .or_else(|| read_first_non_empty_line(&git_dir.join("rebase-apply/onto")));
            let current_target = if let Some(oid) = onto_oid {
                if let Some(name) =
                    resolve_branch_at_oid(runner, repo_path, &oid, head_name_ref.as_deref(), None)?
                {
                    name
                } else {
                    read_short_oid(runner, repo_path, &oid)
                        .unwrap_or_else(|| oid.chars().take(7).collect())
                }
            } else {
                read_head_label(runner, repo_path)?
            };

            let replayed_oid = read_first_non_empty_line(&git_dir.join("REBASE_HEAD"))
                .or_else(|| read_first_non_empty_line(&git_dir.join("rebase-merge/stopped-sha")))
                .or_else(|| {
                    read_first_non_empty_line(&git_dir.join("rebase-apply/original-commit"))
                });
            let incoming_label = if let Some(oid) = replayed_oid {
                let desc = read_commit_short_and_subject(runner, repo_path, &oid)?;
                format!("Incoming ({desc})")
            } else if let Some(subject) =
                read_first_non_empty_line(&git_dir.join("rebase-apply/final-commit"))
            {
                format!("Incoming ({subject})")
            } else {
                "Incoming".to_owned()
            };

            Ok(ConflictSideLabels {
                current_label: format!("Current ({current_target})"),
                incoming_label,
            })
        }
        RepositoryOperation::CherryPick => {
            let head_label = read_head_label(runner, repo_path)?;
            let picked_oid = read_first_non_empty_line(&git_dir.join("CHERRY_PICK_HEAD"))
                .or_else(|| read_first_sequencer_pick_oid(git_dir));
            let incoming_label = if let Some(oid) = picked_oid {
                let desc = read_commit_short_and_subject(runner, repo_path, &oid)?;
                format!("Incoming ({desc})")
            } else {
                "Incoming".to_owned()
            };
            Ok(ConflictSideLabels {
                current_label: format!("Current ({head_label})"),
                incoming_label,
            })
        }
        RepositoryOperation::None => {
            let head_label = read_head_label(runner, repo_path)?;
            Ok(ConflictSideLabels {
                current_label: format!("Current ({head_label})"),
                incoming_label: "Incoming".to_owned(),
            })
        }
    }
}

fn read_first_non_empty_line(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    for line in bytes.split(|&byte| byte == b'\n') {
        let cleaned = line.strip_suffix(b"\r").unwrap_or(line);
        let text = String::from_utf8_lossy(cleaned).trim().to_owned();
        if !text.is_empty() {
            return Some(text);
        }
    }
    None
}

fn read_first_sequencer_pick_oid(git_dir: &Path) -> Option<String> {
    let bytes = fs::read(git_dir.join("sequencer").join("todo")).ok()?;
    for line in bytes.split(|&byte| byte == b'\n') {
        let text = String::from_utf8_lossy(line);
        let trimmed = text.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_ascii_whitespace();
        let (Some(action), Some(oid)) = (parts.next(), parts.next()) else {
            continue;
        };
        if action == "pick" || action == "p" {
            return Some(oid.to_owned());
        }
    }
    None
}

fn read_head_label(runner: &ProcessRunner, repo_path: &Path) -> Result<String, CommandError> {
    let symref = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["symbolic-ref", "--quiet", "--short", "HEAD"],
    )?;
    if symref.success {
        let name = String::from_utf8_lossy(&symref.stdout).trim().to_owned();
        if !name.is_empty() {
            return Ok(name);
        }
    }
    let rev = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--short", "HEAD"],
    )?;
    if rev.success {
        let sha = String::from_utf8_lossy(&rev.stdout).trim().to_owned();
        if !sha.is_empty() {
            return Ok(sha);
        }
    }
    Ok("HEAD".to_owned())
}

fn read_short_oid(runner: &ProcessRunner, repo_path: &Path, oid: &str) -> Option<String> {
    let out = runner
        .run_git_output(repo_path, GitRunMode::Read, ["rev-parse", "--short", oid])
        .ok()?;
    if !out.success {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (!text.is_empty()).then_some(text)
}

fn split_once_byte(bytes: &[u8], delim: u8) -> Option<(&[u8], &[u8])> {
    let pos = bytes.iter().position(|&byte| byte == delim)?;
    Some((&bytes[..pos], &bytes[pos + 1..]))
}

fn read_commit_short_and_subject(
    runner: &ProcessRunner,
    repo_path: &Path,
    oid: &str,
) -> Result<String, CommandError> {
    let out = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["show", "-s", "--format=%h%x00%s", oid],
    )?;
    if out.success
        && let Some((short_raw, subject_raw)) = split_once_byte(&out.stdout, b'\0')
    {
        let short = String::from_utf8_lossy(short_raw).trim().to_owned();
        let subject = String::from_utf8_lossy(subject_raw).trim().to_owned();
        if !short.is_empty() && !subject.is_empty() {
            return Ok(format!("{short} \u{2014} {subject}"));
        }
        if !short.is_empty() {
            return Ok(short);
        }
    }
    Ok(oid.chars().take(7).collect())
}

fn resolve_branch_at_oid(
    runner: &ProcessRunner,
    repo_path: &Path,
    oid: &str,
    exclude_ref: Option<&str>,
    tie_breaker_text: Option<&str>,
) -> Result<Option<String>, CommandError> {
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        [
            "for-each-ref",
            "--points-at",
            oid,
            "--format=%(refname)%00%(refname:short)",
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ],
    )?;
    if !output.success {
        return Ok(None);
    }

    let mut locals = Vec::new();
    let mut remotes = Vec::new();
    let mut tags = Vec::new();
    for line in output.stdout.split(|&byte| byte == b'\n') {
        if line.is_empty() {
            continue;
        }
        let Some((raw_ref, raw_short)) = split_once_byte(line, b'\0') else {
            continue;
        };
        let ref_name = String::from_utf8_lossy(raw_ref).into_owned();
        let short_name = String::from_utf8_lossy(raw_short).into_owned();
        if exclude_ref == Some(ref_name.as_str()) {
            continue;
        }
        let candidate = RefCandidate { short_name };
        if ref_name.starts_with("refs/heads/") {
            locals.push(candidate);
        } else if ref_name.starts_with("refs/remotes/") {
            if !ref_name.ends_with("/HEAD") {
                remotes.push(candidate);
            }
        } else if ref_name.starts_with("refs/tags/") {
            tags.push(candidate);
        }
    }

    if let Some(hint) = tie_breaker_text {
        for candidate in locals.iter().chain(remotes.iter()).chain(tags.iter()) {
            let quoted = format!("'{}'", candidate.short_name);
            if hint.contains(&quoted) {
                return Ok(Some(candidate.short_name.clone()));
            }
        }
    }

    if locals.len() == 1 {
        return Ok(locals
            .into_iter()
            .next()
            .map(|candidate| candidate.short_name));
    }
    if locals.is_empty() && remotes.len() == 1 {
        return Ok(remotes
            .into_iter()
            .next()
            .map(|candidate| candidate.short_name));
    }
    if locals.is_empty() && remotes.is_empty() && tags.len() == 1 {
        return Ok(tags
            .into_iter()
            .next()
            .map(|candidate| candidate.short_name));
    }
    Ok(None)
}

fn compute_conflict_segments_with_endings(
    base: Option<&[TextLine]>,
    current: &[TextLine],
    incoming: &[TextLine],
) -> Vec<ConflictSegment> {
    let raw = match base {
        Some(base_lines) => merge_three_way(base_lines, current, incoming),
        None => merge_two_way_without_base(current, incoming),
    };
    assign_segment_positions(raw)
}

#[cfg(test)]
pub(crate) fn compute_conflict_segments(
    base: Option<&[String]>,
    current: &[String],
    incoming: &[String],
) -> Vec<ConflictSegment> {
    let to_text_lines = |slice: &[String]| -> Vec<TextLine> {
        slice
            .iter()
            .map(|line| TextLine {
                text: line.clone(),
                ending: "\n".to_owned(),
            })
            .collect()
    };
    let base_converted = base.map(to_text_lines);
    let cur_converted = to_text_lines(current);
    let inc_converted = to_text_lines(incoming);
    compute_conflict_segments_with_endings(
        base_converted.as_deref(),
        &cur_converted,
        &inc_converted,
    )
}

fn merge_two_way_without_base(current: &[TextLine], incoming: &[TextLine]) -> Vec<ConflictSegment> {
    let hunks = compute_diff_hunks(current, incoming);
    let mut segments = Vec::new();
    let mut cur_pos = 0usize;
    let mut inc_pos = 0usize;

    for hunk in hunks {
        if cur_pos < hunk.a_start {
            segments.push(make_segment(
                ConflictSegmentKind::Unchanged,
                &current[cur_pos..hunk.a_start],
                &incoming[inc_pos..hunk.b_start],
                &current[cur_pos..hunk.a_start],
            ));
        }
        segments.push(make_segment(
            ConflictSegmentKind::Conflict,
            &current[hunk.a_start..hunk.a_end],
            &incoming[hunk.b_start..hunk.b_end],
            &[],
        ));
        cur_pos = hunk.a_end;
        inc_pos = hunk.b_end;
    }

    if cur_pos < current.len() {
        segments.push(make_segment(
            ConflictSegmentKind::Unchanged,
            &current[cur_pos..],
            &incoming[inc_pos..],
            &current[cur_pos..],
        ));
    }

    segments
}

fn merge_three_way(
    base: &[TextLine],
    current: &[TextLine],
    incoming: &[TextLine],
) -> Vec<ConflictSegment> {
    let cur_hunks = compute_diff_hunks(base, current);
    let inc_hunks = compute_diff_hunks(base, incoming);
    let mut segments = Vec::new();

    let mut cur_idx = 0usize;
    let mut inc_idx = 0usize;
    let mut base_pos = 0usize;
    let mut cur_pos = 0usize;
    let mut inc_pos = 0usize;

    while cur_idx < cur_hunks.len() || inc_idx < inc_hunks.len() {
        let next_cur_start = cur_hunks
            .get(cur_idx)
            .map_or(usize::MAX, |hunk| hunk.a_start);
        let next_inc_start = inc_hunks
            .get(inc_idx)
            .map_or(usize::MAX, |hunk| hunk.a_start);
        let cluster_base_start = next_cur_start.min(next_inc_start);
        let cluster_cur_idx_start = cur_idx;
        let cluster_inc_idx_start = inc_idx;

        let mut cluster_base_end = if next_cur_start <= next_inc_start {
            let end = cur_hunks[cur_idx].a_end;
            cur_idx += 1;
            end
        } else {
            let end = inc_hunks[inc_idx].a_end;
            inc_idx += 1;
            end
        };

        loop {
            let mut grew = false;
            while let Some(hunk) = cur_hunks.get(cur_idx) {
                if hunk.a_start <= cluster_base_end {
                    cluster_base_end = cluster_base_end.max(hunk.a_end);
                    cur_idx += 1;
                    grew = true;
                } else {
                    break;
                }
            }
            while let Some(hunk) = inc_hunks.get(inc_idx) {
                if hunk.a_start <= cluster_base_end {
                    cluster_base_end = cluster_base_end.max(hunk.a_end);
                    inc_idx += 1;
                    grew = true;
                } else {
                    break;
                }
            }
            if !grew {
                break;
            }
        }

        if base_pos < cluster_base_start {
            let len = cluster_base_start - base_pos;
            segments.push(make_segment(
                ConflictSegmentKind::Unchanged,
                &current[cur_pos..cur_pos + len],
                &incoming[inc_pos..inc_pos + len],
                &current[cur_pos..cur_pos + len],
            ));
            base_pos = cluster_base_start;
            cur_pos += len;
            inc_pos += len;
        }

        let cur_cluster = &cur_hunks[cluster_cur_idx_start..cur_idx];
        let inc_cluster = &inc_hunks[cluster_inc_idx_start..inc_idx];
        let cluster_cur_end = if let Some(last) = cur_cluster.last() {
            last.b_end + (cluster_base_end - last.a_end)
        } else {
            cur_pos + (cluster_base_end - base_pos)
        };
        let cluster_inc_end = if let Some(last) = inc_cluster.last() {
            last.b_end + (cluster_base_end - last.a_end)
        } else {
            inc_pos + (cluster_base_end - base_pos)
        };

        let base_slice = &base[base_pos..cluster_base_end];
        let cur_slice = &current[cur_pos..cluster_cur_end];
        let inc_slice = &incoming[inc_pos..cluster_inc_end];

        push_cluster_segments(
            &mut segments,
            base_slice,
            cur_slice,
            inc_slice,
            !cur_cluster.is_empty(),
            !inc_cluster.is_empty(),
        );

        base_pos = cluster_base_end;
        cur_pos = cluster_cur_end;
        inc_pos = cluster_inc_end;
    }

    if base_pos < base.len() {
        segments.push(make_segment(
            ConflictSegmentKind::Unchanged,
            &current[cur_pos..],
            &incoming[inc_pos..],
            &current[cur_pos..],
        ));
    }

    segments
}

fn push_cluster_segments(
    segments: &mut Vec<ConflictSegment>,
    base_slice: &[TextLine],
    cur_slice: &[TextLine],
    inc_slice: &[TextLine],
    cur_changed: bool,
    inc_changed: bool,
) {
    if cur_changed && !inc_changed {
        segments.push(make_segment(
            ConflictSegmentKind::AutoMergedCurrent,
            cur_slice,
            inc_slice,
            cur_slice,
        ));
        return;
    }
    if !cur_changed && inc_changed {
        segments.push(make_segment(
            ConflictSegmentKind::AutoMergedIncoming,
            cur_slice,
            inc_slice,
            inc_slice,
        ));
        return;
    }
    if cur_slice == inc_slice {
        segments.push(make_segment(
            ConflictSegmentKind::AutoMergedBoth,
            cur_slice,
            inc_slice,
            cur_slice,
        ));
        return;
    }

    let common_prefix = cur_slice
        .iter()
        .zip(inc_slice.iter())
        .take_while(|(left, right)| left == right)
        .count();
    let max_suffix = cur_slice.len().min(inc_slice.len()) - common_prefix;
    let common_suffix = cur_slice[common_prefix..]
        .iter()
        .rev()
        .zip(inc_slice[common_prefix..].iter().rev())
        .take(max_suffix)
        .take_while(|(left, right)| left == right)
        .count();

    if common_prefix > 0 {
        let prefix_lines = &cur_slice[..common_prefix];
        let kind =
            if base_slice.len() >= common_prefix && prefix_lines == &base_slice[..common_prefix] {
                ConflictSegmentKind::Unchanged
            } else {
                ConflictSegmentKind::AutoMergedBoth
            };
        segments.push(make_segment(kind, prefix_lines, prefix_lines, prefix_lines));
    }

    let cur_mid = &cur_slice[common_prefix..cur_slice.len() - common_suffix];
    let inc_mid = &inc_slice[common_prefix..inc_slice.len() - common_suffix];
    segments.push(make_segment(
        ConflictSegmentKind::Conflict,
        cur_mid,
        inc_mid,
        &[],
    ));

    if common_suffix > 0 {
        let suffix_lines = &cur_slice[cur_slice.len() - common_suffix..];
        let kind = if base_slice.len() >= common_suffix
            && suffix_lines == &base_slice[base_slice.len() - common_suffix..]
        {
            ConflictSegmentKind::Unchanged
        } else {
            ConflictSegmentKind::AutoMergedBoth
        };
        segments.push(make_segment(kind, suffix_lines, suffix_lines, suffix_lines));
    }
}

fn make_segment(
    kind: ConflictSegmentKind,
    current_lines: &[TextLine],
    incoming_lines: &[TextLine],
    result_lines: &[TextLine],
) -> ConflictSegment {
    ConflictSegment {
        kind,
        block_index: None,
        current_start_line: 1,
        current_lines: current_lines.iter().map(|line| line.text.clone()).collect(),
        current_line_endings: current_lines
            .iter()
            .map(|line| line.ending.clone())
            .collect(),
        incoming_start_line: 1,
        incoming_lines: incoming_lines
            .iter()
            .map(|line| line.text.clone())
            .collect(),
        incoming_line_endings: incoming_lines
            .iter()
            .map(|line| line.ending.clone())
            .collect(),
        result_lines: result_lines.iter().map(|line| line.text.clone()).collect(),
        result_line_endings: result_lines
            .iter()
            .map(|line| line.ending.clone())
            .collect(),
    }
}

fn assign_segment_positions(raw_segments: Vec<ConflictSegment>) -> Vec<ConflictSegment> {
    let mut coalesced: Vec<ConflictSegment> = Vec::with_capacity(raw_segments.len());
    for segment in raw_segments {
        if segment.current_lines.is_empty()
            && segment.incoming_lines.is_empty()
            && segment.result_lines.is_empty()
        {
            continue;
        }
        if segment.kind == ConflictSegmentKind::Unchanged
            && let Some(prev) = coalesced.last_mut()
            && prev.kind == ConflictSegmentKind::Unchanged
        {
            prev.current_lines.extend(segment.current_lines);
            prev.current_line_endings
                .extend(segment.current_line_endings);
            prev.incoming_lines.extend(segment.incoming_lines);
            prev.incoming_line_endings
                .extend(segment.incoming_line_endings);
            prev.result_lines.extend(segment.result_lines);
            prev.result_line_endings.extend(segment.result_line_endings);
            continue;
        }
        coalesced.push(segment);
    }

    let mut cur_line: u32 = 1;
    let mut inc_line: u32 = 1;
    let mut next_block_index: u32 = 0;

    for segment in &mut coalesced {
        segment.current_start_line = cur_line;
        segment.incoming_start_line = inc_line;
        if segment.kind == ConflictSegmentKind::Conflict {
            segment.block_index = Some(next_block_index);
            next_block_index = next_block_index.saturating_add(1);
        } else {
            segment.block_index = None;
        }
        let cur_len = u32::try_from(segment.current_lines.len()).unwrap_or(u32::MAX);
        let inc_len = u32::try_from(segment.incoming_lines.len()).unwrap_or(u32::MAX);
        cur_line = cur_line.saturating_add(cur_len);
        inc_line = inc_line.saturating_add(inc_len);
    }

    coalesced
}

fn compute_diff_hunks(a: &[TextLine], b: &[TextLine]) -> Vec<DiffHunkSpan> {
    let mut prefix = 0usize;
    let max_prefix = a.len().min(b.len());
    while prefix < max_prefix && a[prefix] == b[prefix] {
        prefix += 1;
    }

    let mut suffix = 0usize;
    let max_suffix = (a.len() - prefix).min(b.len() - prefix);
    while suffix < max_suffix && a[a.len() - 1 - suffix] == b[b.len() - 1 - suffix] {
        suffix += 1;
    }

    let a_mid = &a[prefix..a.len() - suffix];
    let b_mid = &b[prefix..b.len() - suffix];
    if a_mid.is_empty() && b_mid.is_empty() {
        return Vec::new();
    }
    if a_mid.is_empty() || b_mid.is_empty() {
        return vec![DiffHunkSpan {
            a_start: prefix,
            a_end: prefix + a_mid.len(),
            b_start: prefix,
            b_end: prefix + b_mid.len(),
        }];
    }

    let ops = myers_diff_ops(a_mid, b_mid);
    let Some(ops) = ops else {
        return vec![DiffHunkSpan {
            a_start: prefix,
            a_end: prefix + a_mid.len(),
            b_start: prefix,
            b_end: prefix + b_mid.len(),
        }];
    };

    let mut hunks = Vec::new();
    let mut a_cursor = prefix;
    let mut b_cursor = prefix;
    let mut open: Option<DiffHunkSpan> = None;

    for op in ops {
        match op {
            DiffOp::Equal => {
                if let Some(hunk) = open.take() {
                    hunks.push(hunk);
                }
                a_cursor += 1;
                b_cursor += 1;
            }
            DiffOp::Delete => {
                let hunk = open.get_or_insert(DiffHunkSpan {
                    a_start: a_cursor,
                    a_end: a_cursor,
                    b_start: b_cursor,
                    b_end: b_cursor,
                });
                a_cursor += 1;
                hunk.a_end = a_cursor;
            }
            DiffOp::Insert => {
                let hunk = open.get_or_insert(DiffHunkSpan {
                    a_start: a_cursor,
                    a_end: a_cursor,
                    b_start: b_cursor,
                    b_end: b_cursor,
                });
                b_cursor += 1;
                hunk.b_end = b_cursor;
            }
        }
    }
    if let Some(hunk) = open {
        hunks.push(hunk);
    }
    hunks
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DiffOp {
    Equal,
    Delete,
    Insert,
}

#[expect(
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    reason = "Myers algorithm uses signed k-diagonals bounded by slice lengths <= MAX_CONFLICT_TEXT_BYTES"
)]
fn myers_diff_ops(left: &[TextLine], right: &[TextLine]) -> Option<Vec<DiffOp>> {
    let left_len = left.len();
    let right_len = right.len();
    let max_d = (left_len + right_len).min(MAX_MYERS_DIFF_STEPS);
    let offset = max_d as isize;
    let width = max_d * 2 + 1;
    let mut frontier = vec![0_isize; width];
    let mut trace: Vec<Vec<isize>> = Vec::new();

    for edit_dist in 0..=max_d {
        let dist_signed = edit_dist as isize;
        trace.push(frontier.clone());
        let mut diag = -dist_signed;
        while diag <= dist_signed {
            let idx = (diag + offset) as usize;
            let mut pos_x = if diag == -dist_signed
                || (diag != dist_signed
                    && frontier[(diag - 1 + offset) as usize]
                        < frontier[(diag + 1 + offset) as usize])
            {
                frontier[(diag + 1 + offset) as usize]
            } else {
                frontier[(diag - 1 + offset) as usize] + 1
            };
            let mut pos_y = pos_x - diag;
            while pos_x >= 0
                && pos_y >= 0
                && (pos_x as usize) < left_len
                && (pos_y as usize) < right_len
                && left[pos_x as usize] == right[pos_y as usize]
            {
                pos_x += 1;
                pos_y += 1;
            }
            frontier[idx] = pos_x;
            if (pos_x as usize) >= left_len && (pos_y as usize) >= right_len {
                return Some(backtrack_myers(
                    &trace,
                    left_len as isize,
                    right_len as isize,
                    offset,
                ));
            }
            diag += 2;
        }
    }
    None
}

#[expect(
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    reason = "Myers trace coordinates stay within [0, max_d]"
)]
fn backtrack_myers(
    trace: &[Vec<isize>],
    mut pos_x: isize,
    mut pos_y: isize,
    offset: isize,
) -> Vec<DiffOp> {
    let mut ops = Vec::new();
    for (dist_idx, frontier) in trace.iter().enumerate().rev() {
        let dist = dist_idx as isize;
        let diag = pos_x - pos_y;
        let prev_diag = if diag == -dist
            || (diag != dist
                && frontier[(diag - 1 + offset) as usize] < frontier[(diag + 1 + offset) as usize])
        {
            diag + 1
        } else {
            diag - 1
        };
        let prev_x = frontier[(prev_diag + offset) as usize];
        let prev_y = prev_x - prev_diag;

        while pos_x > prev_x && pos_y > prev_y {
            ops.push(DiffOp::Equal);
            pos_x -= 1;
            pos_y -= 1;
        }
        if dist > 0 {
            if pos_x == prev_x {
                ops.push(DiffOp::Insert);
            } else {
                ops.push(DiffOp::Delete);
            }
            pos_x = prev_x;
            pos_y = prev_y;
        }
    }
    ops.reverse();
    ops
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::status::read_working_copy_status;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::os::unix::fs::symlink;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn lines(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_owned()).collect()
    }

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

    fn commit_bytes(runner: &ProcessRunner, dir: &Path, rel: &str, bytes: &[u8], message: &str) {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&path, bytes).expect("write file");
        git_run(runner, dir, ["--literal-pathspecs", "add", "--", rel]);
        git_run(runner, dir, ["commit", "-m", message]);
    }

    fn commit_file(runner: &ProcessRunner, dir: &Path, rel: &str, content: &str, message: &str) {
        commit_bytes(runner, dir, rel, content.as_bytes(), message);
    }

    #[test]
    fn parses_unmerged_stage_records_for_target_path_only() {
        let mut raw = Vec::new();
        raw.extend_from_slice(b"100644 1111111111111111111111111111111111111111 1\tother.txt\0");
        raw.extend_from_slice(b"100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 1\tsrc/app.ts\0");
        raw.extend_from_slice(b"100644 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 2\tsrc/app.ts\0");
        raw.extend_from_slice(b"100755 cccccccccccccccccccccccccccccccccccccccc 3\tsrc/app.ts\0");

        let stages = parse_unmerged_stages(&raw, b"src/app.ts").expect("parse stages");
        assert_eq!(
            stages.base,
            Some(StageEntry {
                mode: "100644".to_owned(),
                oid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
            })
        );
        assert_eq!(
            stages.current,
            Some(StageEntry {
                mode: "100644".to_owned(),
                oid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_owned(),
            })
        );
        assert_eq!(
            stages.incoming,
            Some(StageEntry {
                mode: "100755".to_owned(),
                oid: "cccccccccccccccccccccccccccccccccccccccc".to_owned(),
            })
        );
    }

    #[test]
    fn computes_three_way_segments_with_auto_merge_convergent_and_marker_lines() {
        let base = lines(&["header", "a", "middle", "=======", "b", "footer"]);
        let current = lines(&["header", "a-cur", "middle", "=======", "b-cur", "footer"]);
        let incoming = lines(&["header", "a", "middle", "=======", "b-inc", "footer-inc"]);

        let segments = compute_conflict_segments(Some(&base), &current, &incoming);
        assert_eq!(
            segments,
            vec![
                ConflictSegment {
                    kind: ConflictSegmentKind::Unchanged,
                    block_index: None,
                    current_start_line: 1,
                    current_lines: lines(&["header"]),
                    current_line_endings: lines(&["\n"]),
                    incoming_start_line: 1,
                    incoming_lines: lines(&["header"]),
                    incoming_line_endings: lines(&["\n"]),
                    result_lines: lines(&["header"]),
                    result_line_endings: lines(&["\n"]),
                },
                ConflictSegment {
                    kind: ConflictSegmentKind::AutoMergedCurrent,
                    block_index: None,
                    current_start_line: 2,
                    current_lines: lines(&["a-cur"]),
                    current_line_endings: lines(&["\n"]),
                    incoming_start_line: 2,
                    incoming_lines: lines(&["a"]),
                    incoming_line_endings: lines(&["\n"]),
                    result_lines: lines(&["a-cur"]),
                    result_line_endings: lines(&["\n"]),
                },
                ConflictSegment {
                    kind: ConflictSegmentKind::Unchanged,
                    block_index: None,
                    current_start_line: 3,
                    current_lines: lines(&["middle", "======="]),
                    current_line_endings: lines(&["\n", "\n"]),
                    incoming_start_line: 3,
                    incoming_lines: lines(&["middle", "======="]),
                    incoming_line_endings: lines(&["\n", "\n"]),
                    result_lines: lines(&["middle", "======="]),
                    result_line_endings: lines(&["\n", "\n"]),
                },
                ConflictSegment {
                    kind: ConflictSegmentKind::Conflict,
                    block_index: Some(0),
                    current_start_line: 5,
                    current_lines: lines(&["b-cur", "footer"]),
                    current_line_endings: lines(&["\n", "\n"]),
                    incoming_start_line: 5,
                    incoming_lines: lines(&["b-inc", "footer-inc"]),
                    incoming_line_endings: lines(&["\n", "\n"]),
                    result_lines: Vec::new(),
                    result_line_endings: Vec::new(),
                },
            ]
        );
    }

    #[test]
    fn computes_add_add_conflicts_without_base() {
        let current = lines(&["shared", "only-cur"]);
        let incoming = lines(&["shared", "only-inc"]);
        let segments = compute_conflict_segments(None, &current, &incoming);
        assert_eq!(segments.len(), 2);
        assert_eq!(segments[0].kind, ConflictSegmentKind::Unchanged);
        assert_eq!(segments[1].kind, ConflictSegmentKind::Conflict);
        assert_eq!(segments[1].block_index, Some(0));
        assert_eq!(segments[1].current_start_line, 2);
        assert_eq!(segments[1].incoming_start_line, 2);
    }

    #[test]
    fn rejects_invalid_or_escaping_conflict_paths() {
        for invalid in [
            b"".as_slice(),
            b"bad\0path",
            b"dir/",
            b"../escape.txt",
            b"/abs.txt",
            b".git/HEAD",
            b".GIT/config",
        ] {
            assert!(
                validate_conflict_path(invalid).is_err(),
                "path {:?} must be rejected",
                String::from_utf8_lossy(invalid)
            );
        }
    }

    fn setup_conflict_repo(runner: &ProcessRunner, dir: &Path) -> (String, String) {
        init_repo(runner, dir);
        let base_text = "alpha\n=======\nbeta\n";
        let topic_text = "alpha\n=======\ntopic-beta\n";
        let main_text = "alpha\n=======\nmain-beta\n";
        commit_file(runner, dir, "doc.txt", base_text, "base");

        git_run(runner, dir, ["checkout", "-b", "topic"]);
        commit_file(runner, dir, "doc.txt", topic_text, "Topic edit");
        let topic_sha = git_run(runner, dir, ["rev-parse", "--short", "HEAD"]);
        let topic_full = git_run(runner, dir, ["rev-parse", "HEAD"]);

        git_run(runner, dir, ["checkout", "main"]);
        commit_file(runner, dir, "doc.txt", main_text, "Main edit");
        (topic_sha, topic_full)
    }

    #[test]
    fn integration_merge_diff3_zdiff3_and_marker_lines() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        setup_conflict_repo(&runner, &repo_dir);

        git_run(
            &runner,
            &repo_dir,
            ["config", "merge.conflictStyle", "diff3"],
        );
        let merge_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("run merge");
        assert!(!merge_out.success);
        let diff3_conflict =
            read_conflict_file(&runner, &repo_dir, b"doc.txt").expect("read merge diff3");
        assert_eq!(diff3_conflict.operation, RepositoryOperation::Merge);
        assert_eq!(diff3_conflict.labels.current_label, "Current (main)");
        assert_eq!(diff3_conflict.labels.incoming_label, "Incoming (topic)");
        assert!(
            !diff3_conflict
                .labels
                .current_label
                .to_lowercase()
                .contains("ours")
        );
        assert!(
            !diff3_conflict
                .labels
                .incoming_label
                .to_lowercase()
                .contains("theirs")
        );
        if let ConflictFileContent::Text {
            segments,
            conflict_count,
            ..
        } = &diff3_conflict.content
        {
            assert_eq!(*conflict_count, 1);
            assert_eq!(segments.len(), 2);
            assert_eq!(segments[0].kind, ConflictSegmentKind::Unchanged);
            assert_eq!(segments[0].current_lines, lines(&["alpha", "======="]));
            assert_eq!(segments[1].kind, ConflictSegmentKind::Conflict);
            assert_eq!(segments[1].current_lines, lines(&["main-beta"]));
            assert_eq!(segments[1].incoming_lines, lines(&["topic-beta"]));
        } else {
            unreachable!("expected text conflict");
        }
        git_run(&runner, &repo_dir, ["merge", "--abort"]);

        git_run(
            &runner,
            &repo_dir,
            ["config", "merge.conflictStyle", "zdiff3"],
        );
        let merge_z_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("run merge zdiff3");
        assert!(!merge_z_out.success);
        let zdiff3_conflict =
            read_conflict_file(&runner, &repo_dir, b"doc.txt").expect("read merge zdiff3");
        assert_eq!(zdiff3_conflict, diff3_conflict);
    }

    #[test]
    fn integration_rebase_cherry_pick_stash_labels_and_text_resolution() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let (topic_sha, topic_full) = setup_conflict_repo(&runner, &repo_dir);

        // Cherry-pick conflict.
        let cp_out = runner
            .run_git_output(
                &repo_dir,
                GitRunMode::Mutation,
                ["cherry-pick", &topic_full],
            )
            .expect("run cherry-pick");
        assert!(!cp_out.success);
        let cp_conflict =
            read_conflict_file(&runner, &repo_dir, b"doc.txt").expect("read cherry-pick");
        assert_eq!(cp_conflict.operation, RepositoryOperation::CherryPick);
        assert_eq!(cp_conflict.labels.current_label, "Current (main)");
        assert_eq!(
            cp_conflict.labels.incoming_label,
            format!("Incoming ({topic_sha} \u{2014} Topic edit)")
        );
        git_run(&runner, &repo_dir, ["cherry-pick", "--abort"]);

        // Rebase conflict (default merge backend): Current = onto branch (main), Incoming = replayed commit.
        git_run(&runner, &repo_dir, ["checkout", "topic"]);
        let rebase_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["rebase", "main"])
            .expect("run rebase");
        assert!(!rebase_out.success);
        let rebase_conflict =
            read_conflict_file(&runner, &repo_dir, b"doc.txt").expect("read rebase");
        assert_eq!(rebase_conflict.operation, RepositoryOperation::Rebase);
        assert_eq!(rebase_conflict.labels.current_label, "Current (main)");
        assert_eq!(
            rebase_conflict.labels.incoming_label,
            format!("Incoming ({topic_sha} \u{2014} Topic edit)")
        );
        if let ConflictFileContent::Text { segments, .. } = &rebase_conflict.content {
            assert_eq!(segments[1].current_lines, lines(&["main-beta"]));
            assert_eq!(segments[1].incoming_lines, lines(&["topic-beta"]));
        } else {
            unreachable!("expected rebase text conflict");
        }

        let resolved = resolve_conflict_file(
            &runner,
            &repo_dir,
            b"doc.txt",
            &rebase_conflict.version,
            &ConflictResolution::Text {
                content: "alpha\n=======\nmain-beta\ntopic-beta\n".to_owned(),
            },
        )
        .expect("resolve rebase text");
        assert_eq!(resolved.remaining_conflict_count, 0);
        assert_eq!(
            fs::read_to_string(repo_dir.join("doc.txt")).expect("read resolved file"),
            "alpha\n=======\nmain-beta\ntopic-beta\n"
        );
        assert_eq!(
            git_run(&runner, &repo_dir, ["show", ":doc.txt"]),
            "alpha\n=======\nmain-beta\ntopic-beta"
        );
        git_run(&runner, &repo_dir, ["rebase", "--abort"]);

        // Terminal stash apply conflict (unknown operation -> generic D18 labels).
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        fs::write(repo_dir.join("doc.txt"), "alpha\n=======\nstash-beta\n").expect("write stash");
        git_run(&runner, &repo_dir, ["stash", "push", "-m", "WIP doc"]);
        commit_file(
            &runner,
            &repo_dir,
            "doc.txt",
            "alpha\n=======\nmain-v2\n",
            "Main v2",
        );
        let stash_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["stash", "apply"])
            .expect("run stash apply");
        assert!(!stash_out.success);
        let stash_conflict =
            read_conflict_file(&runner, &repo_dir, b"doc.txt").expect("read stash conflict");
        assert_eq!(stash_conflict.operation, RepositoryOperation::None);
        assert_eq!(stash_conflict.labels.current_label, "Current (main)");
        assert_eq!(stash_conflict.labels.incoming_label, "Incoming");
    }

    fn setup_binary_and_deleted_conflict_repo(runner: &ProcessRunner, repo_dir: &Path) {
        init_repo(runner, repo_dir);
        commit_bytes(runner, repo_dir, "bin.dat", b"\x00\x01base\x02", "base bin");
        commit_file(runner, repo_dir, "ud.txt", "base\n", "base ud");
        commit_file(runner, repo_dir, "du.txt", "base\n", "base du");

        git_run(runner, repo_dir, ["checkout", "-b", "topic"]);
        commit_bytes(
            runner,
            repo_dir,
            "bin.dat",
            b"\x00\x01topic\x03",
            "topic bin",
        );
        fs::remove_file(repo_dir.join("ud.txt")).expect("delete ud on topic");
        git_run(runner, repo_dir, ["add", "-A"]);
        git_run(runner, repo_dir, ["commit", "-m", "topic delete ud"]);
        commit_file(runner, repo_dir, "du.txt", "topic du\n", "topic edit du");

        git_run(runner, repo_dir, ["checkout", "main"]);
        commit_bytes(runner, repo_dir, "bin.dat", b"\x00\x01main\x04", "main bin");
        commit_file(runner, repo_dir, "ud.txt", "main ud\n", "main edit ud");
        fs::remove_file(repo_dir.join("du.txt")).expect("delete du on main");
        git_run(runner, repo_dir, ["add", "-A"]);
        git_run(runner, repo_dir, ["commit", "-m", "main delete du"]);

        let merge_out = runner
            .run_git_output(repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("run merge");
        assert!(!merge_out.success);
    }

    #[test]
    fn integration_resolves_binary_and_deleted_on_one_side_conflicts() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        setup_binary_and_deleted_conflict_repo(&runner, &repo_dir);

        let bin_conflict =
            read_conflict_file(&runner, &repo_dir, b"bin.dat").expect("read bin conflict");
        assert_eq!(
            bin_conflict.content,
            ConflictFileContent::WholeFile {
                reason: ConflictWholeFileReason::Binary,
                current_size: Some(7),
                incoming_size: Some(8),
                current_detail: None,
                incoming_detail: None,
            }
        );

        let ud_conflict =
            read_conflict_file(&runner, &repo_dir, b"ud.txt").expect("read ud conflict");
        assert_eq!(
            ud_conflict.content,
            ConflictFileContent::DeletedOnOneSide {
                current_present: true,
                incoming_present: false,
                current_is_binary: false,
                incoming_is_binary: false,
                current_size: Some(8),
                incoming_size: None,
                current_detail: None,
                incoming_detail: None,
            }
        );

        let du_conflict =
            read_conflict_file(&runner, &repo_dir, b"du.txt").expect("read du conflict");
        assert_eq!(
            du_conflict.content,
            ConflictFileContent::DeletedOnOneSide {
                current_present: false,
                incoming_present: true,
                current_is_binary: false,
                incoming_is_binary: false,
                current_size: None,
                incoming_size: Some(9),
                current_detail: None,
                incoming_detail: None,
            }
        );

        let r1 = resolve_conflict_file(
            &runner,
            &repo_dir,
            b"bin.dat",
            &bin_conflict.version,
            &ConflictResolution::KeepIncoming,
        )
        .expect("resolve bin.dat");
        assert_eq!(r1.remaining_conflict_count, 2);
        assert_eq!(
            fs::read(repo_dir.join("bin.dat")).expect("read resolved bin"),
            b"\x00\x01topic\x03"
        );

        let r2 = resolve_conflict_file(
            &runner,
            &repo_dir,
            b"ud.txt",
            &ud_conflict.version,
            &ConflictResolution::DeleteFile,
        )
        .expect("resolve ud.txt");
        assert_eq!(r2.remaining_conflict_count, 1);
        assert!(!repo_dir.join("ud.txt").exists());

        let r3 = resolve_conflict_file(
            &runner,
            &repo_dir,
            b"du.txt",
            &du_conflict.version,
            &ConflictResolution::KeepIncoming,
        )
        .expect("resolve du.txt");
        assert_eq!(r3.remaining_conflict_count, 0);
        assert_eq!(
            fs::read_to_string(repo_dir.join("du.txt")).expect("read resolved du"),
            "topic du\n"
        );

        let status = read_working_copy_status(&runner, &repo_dir).expect("status after resolve");
        assert!(!status.entries.iter().any(|entry| entry.conflicted));
    }

    #[test]
    fn integration_rebase_apply_backend_labels_and_stages() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let (topic_sha, _) = setup_conflict_repo(&runner, &repo_dir);

        git_run(&runner, &repo_dir, ["checkout", "topic"]);
        let rebase_out = runner
            .run_git_output(
                &repo_dir,
                GitRunMode::Mutation,
                ["rebase", "--apply", "main"],
            )
            .expect("run rebase --apply");
        assert!(!rebase_out.success);

        let conflict =
            read_conflict_file(&runner, &repo_dir, b"doc.txt").expect("read apply rebase");
        assert_eq!(conflict.operation, RepositoryOperation::Rebase);
        assert_eq!(conflict.labels.current_label, "Current (main)");
        assert_eq!(
            conflict.labels.incoming_label,
            format!("Incoming ({topic_sha} \u{2014} Topic edit)")
        );
        if let ConflictFileContent::Text { segments, .. } = &conflict.content {
            assert_eq!(segments[1].current_lines, lines(&["main-beta"]));
            assert_eq!(segments[1].incoming_lines, lines(&["topic-beta"]));
        } else {
            unreachable!("expected rebase --apply text conflict");
        }
    }

    #[test]
    fn rejects_stale_conflict_version_on_worktree_or_stage_change() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        setup_conflict_repo(&runner, &repo_dir);

        let merge_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("run merge");
        assert!(!merge_out.success);

        let loaded = read_conflict_file(&runner, &repo_dir, b"doc.txt").expect("load conflict");

        // External edit to working tree file invalidates expected version.
        fs::write(repo_dir.join("doc.txt"), "edited outside\n").expect("external write");
        let err = resolve_conflict_file(
            &runner,
            &repo_dir,
            b"doc.txt",
            &loaded.version,
            &ConflictResolution::Text {
                content: "stale write\n".to_owned(),
            },
        )
        .expect_err("stale version must be rejected");
        assert!(err.message.contains("changed on disk"));
        assert_eq!(
            fs::read_to_string(repo_dir.join("doc.txt")).expect("read external edit"),
            "edited outside\n"
        );
    }

    #[test]
    fn non_utf8_conflict_falls_back_to_whole_file_and_preserves_bytes_on_keep() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_bytes(&runner, &repo_dir, "latin1.txt", b"caf\xe9\n", "base");
        git_run(&runner, &repo_dir, ["checkout", "-b", "topic"]);
        commit_bytes(
            &runner,
            &repo_dir,
            "latin1.txt",
            b"caf\xe9-topic\n",
            "topic",
        );
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_bytes(&runner, &repo_dir, "latin1.txt", b"caf\xe9-main\n", "main");

        let merge_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("run merge");
        assert!(!merge_out.success);

        let loaded = read_conflict_file(&runner, &repo_dir, b"latin1.txt").expect("read non-utf8");
        assert_eq!(
            loaded.content,
            ConflictFileContent::WholeFile {
                reason: ConflictWholeFileReason::NonUtf8,
                current_size: Some(10),
                incoming_size: Some(11),
                current_detail: None,
                incoming_detail: None,
            }
        );

        resolve_conflict_file(
            &runner,
            &repo_dir,
            b"latin1.txt",
            &loaded.version,
            &ConflictResolution::KeepIncoming,
        )
        .expect("keep incoming raw bytes");
        assert_eq!(
            fs::read(repo_dir.join("latin1.txt")).expect("read resolved"),
            b"caf\xe9-topic\n"
        );
    }

    #[test]
    fn applies_worktree_conversions_and_preserves_line_endings() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(
            &runner,
            &repo_dir,
            ".gitattributes",
            "crlf.txt text eol=crlf\n",
            "attrs",
        );
        commit_file(&runner, &repo_dir, "crlf.txt", "base\n", "base crlf");
        commit_bytes(
            &runner,
            &repo_dir,
            "mixed.txt",
            b"one\r\ntwo\n",
            "base mixed",
        );

        git_run(&runner, &repo_dir, ["checkout", "-b", "topic"]);
        commit_file(&runner, &repo_dir, "crlf.txt", "topic\n", "topic crlf");
        commit_bytes(
            &runner,
            &repo_dir,
            "mixed.txt",
            b"one\r\nincoming-no-eof",
            "topic mixed",
        );

        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "crlf.txt", "main\n", "main crlf");
        commit_bytes(
            &runner,
            &repo_dir,
            "mixed.txt",
            b"one\r\ncurrent-with-eof\n",
            "main mixed",
        );

        let merge_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("run merge");
        assert!(!merge_out.success);

        let crlf_loaded =
            read_conflict_file(&runner, &repo_dir, b"crlf.txt").expect("read crlf conflict");
        resolve_conflict_file(
            &runner,
            &repo_dir,
            b"crlf.txt",
            &crlf_loaded.version,
            &ConflictResolution::Text {
                content: "main\ntopic\n".to_owned(),
            },
        )
        .expect("resolve eol=crlf");
        assert_eq!(
            fs::read(repo_dir.join("crlf.txt")).expect("read crlf bytes"),
            b"main\r\ntopic\r\n"
        );
        assert_eq!(
            git_run(&runner, &repo_dir, ["show", ":crlf.txt"]),
            "main\ntopic"
        );

        let mixed_loaded =
            read_conflict_file(&runner, &repo_dir, b"mixed.txt").expect("read mixed conflict");
        if let ConflictFileContent::Text { segments, .. } = &mixed_loaded.content {
            assert_eq!(segments[0].result_lines, lines(&["one"]));
            assert_eq!(segments[0].result_line_endings, lines(&["\r\n"]));
            assert_eq!(segments[1].current_line_endings, lines(&["\n"]));
            assert_eq!(segments[1].incoming_line_endings, lines(&[""]));
        } else {
            unreachable!("expected text conflict for mixed.txt");
        }
        resolve_conflict_file(
            &runner,
            &repo_dir,
            b"mixed.txt",
            &mixed_loaded.version,
            &ConflictResolution::Text {
                content: "one\r\nincoming-no-eof".to_owned(),
            },
        )
        .expect("resolve mixed.txt");
        assert_eq!(
            fs::read(repo_dir.join("mixed.txt")).expect("read mixed bytes"),
            b"one\r\nincoming-no-eof"
        );
    }

    #[test]
    fn refuses_write_through_symlink_ancestor_directory() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let outside_dir = temp.path().join("outside");
        fs::create_dir_all(&outside_dir).expect("create outside dir");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "nested/doc.txt", "base\n", "base");
        git_run(&runner, &repo_dir, ["checkout", "-b", "topic"]);
        commit_file(&runner, &repo_dir, "nested/doc.txt", "topic\n", "topic");
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "nested/doc.txt", "main\n", "main");

        let merge_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("run merge");
        assert!(!merge_out.success);

        let loaded =
            read_conflict_file(&runner, &repo_dir, b"nested/doc.txt").expect("load conflict");

        fs::remove_dir_all(repo_dir.join("nested")).expect("remove nested dir");
        symlink(&outside_dir, repo_dir.join("nested")).expect("symlink nested outside");

        let updated =
            read_conflict_file(&runner, &repo_dir, b"nested/doc.txt").expect("reload conflict");
        assert_ne!(updated.version, loaded.version);

        let err = resolve_conflict_file(
            &runner,
            &repo_dir,
            b"nested/doc.txt",
            &updated.version,
            &ConflictResolution::Text {
                content: "pwned\n".to_owned(),
            },
        )
        .expect_err("symlink ancestor must be refused");
        assert!(err.message.contains("symlink"));
        assert!(!outside_dir.join("doc.txt").exists());
    }

    #[test]
    fn ambiguous_rebase_branch_falls_back_to_commit_label() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "doc.txt", "base\n", "base");
        git_run(&runner, &repo_dir, ["branch", "alias-a"]);
        git_run(&runner, &repo_dir, ["checkout", "-b", "topic"]);
        commit_file(&runner, &repo_dir, "doc.txt", "topic\n", "topic");

        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "doc.txt", "main\n", "main");
        git_run(&runner, &repo_dir, ["branch", "aaa-ambiguous"]);
        let main_sha = git_run(&runner, &repo_dir, ["rev-parse", "--short=7", "main"]);

        let main_full = git_run(&runner, &repo_dir, ["rev-parse", "main"]);
        git_run(&runner, &repo_dir, ["checkout", "topic"]);
        let rebase_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["rebase", &main_full])
            .expect("run rebase");
        assert!(!rebase_out.success);

        let rebase_conflict =
            read_conflict_file(&runner, &repo_dir, b"doc.txt").expect("read ambiguous rebase");
        assert_eq!(
            rebase_conflict.labels.current_label,
            format!("Current ({main_sha})")
        );
    }

    fn commit_gitlink(
        runner: &ProcessRunner,
        repo_dir: &Path,
        oid: &str,
        path_bytes: &[u8],
        message: &str,
    ) {
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                [
                    OsStr::new("update-index"),
                    OsStr::new("--add"),
                    OsStr::new("--cacheinfo"),
                    OsStr::new("160000"),
                    OsStr::new(oid),
                    OsStr::from_bytes(path_bytes),
                ],
            )
            .expect("stage gitlink");
        git_run(runner, repo_dir, ["commit", "-m", message]);
    }

    #[test]
    fn handles_gitlink_conflicts_with_non_utf8_paths() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let sub_a = temp.path().join("sub_a");
        init_repo(&runner, &sub_a);
        commit_file(&runner, &sub_a, "f.txt", "a\n", "sub a");
        let oid_a = git_run(&runner, &sub_a, ["rev-parse", "HEAD"]);
        commit_file(&runner, &sub_a, "f.txt", "b\n", "sub b");
        let oid_b = git_run(&runner, &sub_a, ["rev-parse", "HEAD"]);
        commit_file(&runner, &sub_a, "f.txt", "c\n", "sub c");
        let oid_c = git_run(&runner, &sub_a, ["rev-parse", "HEAD"]);

        let gitlink_path = b"sub-\xff-mod";
        commit_gitlink(&runner, &repo_dir, &oid_a, gitlink_path, "base gitlink");
        git_run(&runner, &repo_dir, ["checkout", "-b", "sub-topic"]);
        commit_gitlink(&runner, &repo_dir, &oid_b, gitlink_path, "topic gitlink");
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_gitlink(&runner, &repo_dir, &oid_c, gitlink_path, "main gitlink");

        let merge_sub = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "sub-topic"])
            .expect("merge gitlink conflict");
        assert!(!merge_sub.success);

        let sub_conflict =
            read_conflict_file(&runner, &repo_dir, gitlink_path).expect("read gitlink conflict");
        assert_eq!(
            sub_conflict.content,
            ConflictFileContent::WholeFile {
                reason: ConflictWholeFileReason::Gitlink,
                current_size: None,
                incoming_size: None,
                current_detail: Some(format!("Submodule commit {}", short_hex(&oid_c))),
                incoming_detail: Some(format!("Submodule commit {}", short_hex(&oid_b))),
            }
        );

        let resolved = resolve_conflict_file(
            &runner,
            &repo_dir,
            gitlink_path,
            &sub_conflict.version,
            &ConflictResolution::KeepIncoming,
        )
        .expect("resolve gitlink with non-UTF-8 path bytes");
        assert_eq!(resolved.remaining_conflict_count, 0);
        let stage_out = runner
            .run_git(&repo_dir, GitRunMode::Read, ["ls-files", "--stage", "-z"])
            .expect("read stage");
        assert!(
            stage_out
                .stdout
                .windows(gitlink_path.len())
                .any(|w| w == gitlink_path)
        );
        assert!(
            stage_out
                .stdout
                .windows(oid_b.len())
                .any(|w| w == oid_b.as_bytes())
        );
    }

    #[test]
    fn enforces_line_budget_before_allocating_and_treats_minus_text_as_text() {
        let within = vec![b'\n'; MAX_CONFLICT_TEXT_LINES];
        assert!(!exceeds_line_budget(&within));
        let too_many = vec![b'\n'; MAX_CONFLICT_TEXT_LINES + 1];
        assert!(exceeds_line_budget(&too_many));

        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(
            &runner,
            &repo_dir,
            ".gitattributes",
            "*.txt -text\n",
            "attrs",
        );
        commit_file(&runner, &repo_dir, "notes.txt", "base\n", "base");
        git_run(&runner, &repo_dir, ["checkout", "-b", "topic"]);
        commit_file(&runner, &repo_dir, "notes.txt", "topic\n", "topic");
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "notes.txt", "main\n", "main");

        let merge_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("run merge");
        assert!(!merge_out.success);

        let loaded = read_conflict_file(&runner, &repo_dir, b"notes.txt").expect("read -text");
        assert!(matches!(loaded.content, ConflictFileContent::Text { .. }));
    }
}
