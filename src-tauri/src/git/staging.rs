use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::commit_detail::{FileChangeStatus, parse_raw_and_numstat_z};
use crate::git::diff::{
    DiffHunk, DiffLine, DiffLineKind, FileDiff, MAX_DIFF_BYTES, MAX_DIFF_LINES, make_pathspec,
    select_matching_stat, should_exclude_descendants,
};
use crate::git::error::CommandError;
use crate::git::patch::{
    DiffLineRef, PatchDirection, RawDiffSection, build_selected_lines_patch, diff_fingerprint,
    parse_raw_unified_diff_sections,
};
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::git::status::{WorkingCopyChangeType, WorkingCopySide, parse_status_v2_z};

/// Structured diff payload for a single staged, unstaged, or untracked working-copy
/// entry, including line-staging eligibility and a staleness fingerprint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkingCopyFileDiff {
    pub side: WorkingCopySide,
    pub diff: FileDiff,
    pub is_untracked: bool,
    pub is_conflicted: bool,
    pub can_stage_lines: bool,
    pub diff_fingerprint: String,
}

fn validate_relative_path_bytes(path_bytes: &[u8]) -> Result<&Path, CommandError> {
    if path_bytes.is_empty() {
        return Err(CommandError::internal("File path must not be empty."));
    }
    let rel = Path::new(OsStr::from_bytes(path_bytes));
    let mut has_component = false;
    for component in rel.components() {
        match component {
            Component::Normal(_) => has_component = true,
            Component::CurDir
            | Component::ParentDir
            | Component::RootDir
            | Component::Prefix(_) => {
                return Err(CommandError::internal(format!(
                    "Invalid repository-relative path `{}`.",
                    String::from_utf8_lossy(path_bytes)
                )));
            }
        }
    }
    if !has_component {
        return Err(CommandError::internal("File path must not be empty."));
    }
    Ok(rel)
}

fn push_literal_pathspec(
    args: &mut Vec<OsString>,
    path_bytes: &[u8],
    other_endpoint: Option<&[u8]>,
) {
    args.push(make_pathspec(b":(literal)", path_bytes, b""));
    if !path_bytes.ends_with(b"/") && should_exclude_descendants(path_bytes, other_endpoint) {
        args.push(make_pathspec(b":(exclude,literal)", path_bytes, b"/"));
    }
}

fn build_scoped_status_args(path_bytes: &[u8], old_path_bytes: Option<&[u8]>) -> Vec<OsString> {
    let mut args = vec![
        OsString::from("status"),
        OsString::from("--porcelain=v2"),
        OsString::from("-z"),
        OsString::from("--untracked-files=all"),
        OsString::from("--"),
    ];
    let rename_old = old_path_bytes.filter(|&old| old != path_bytes);
    if let Some(old) = rename_old {
        push_literal_pathspec(&mut args, old, Some(path_bytes));
    }
    push_literal_pathspec(&mut args, path_bytes, rename_old);
    args
}

fn build_working_copy_diff_args(
    side: WorkingCopySide,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
    extra_flags: &[&str],
) -> Vec<OsString> {
    let mut args = Vec::with_capacity(10 + extra_flags.len());
    args.push(OsString::from("diff"));
    let rename_old = old_path_bytes.filter(|&old| old != path_bytes);
    match side {
        WorkingCopySide::Staged => {
            args.push(OsString::from("--cached"));
            args.push(OsString::from("--find-renames"));
        }
        WorkingCopySide::Unstaged => {
            if rename_old.is_some() {
                args.push(OsString::from("--find-renames"));
            } else {
                args.push(OsString::from("--no-renames"));
            }
        }
    }
    for &flag in extra_flags {
        args.push(OsString::from(flag));
    }
    args.push(OsString::from("--"));
    if let Some(old) = rename_old {
        push_literal_pathspec(&mut args, old, Some(path_bytes));
    }
    push_literal_pathspec(&mut args, path_bytes, rename_old);
    args
}

fn raw_section_matches_target(
    section: &RawDiffSection,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
) -> bool {
    if let Some(expected_old) = old_path_bytes
        && section.rename_to.as_deref() == Some(path_bytes)
        && section.rename_from.as_deref() == Some(expected_old)
    {
        return true;
    }

    section.new_header_path.as_deref() == Some(path_bytes)
        || section.rename_to.as_deref() == Some(path_bytes)
        || section.old_header_path.as_deref() == Some(path_bytes)
}

fn collect_matching_raw_sections(
    sections: Vec<RawDiffSection>,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
) -> Vec<RawDiffSection> {
    sections
        .into_iter()
        .filter(|section| raw_section_matches_target(section, path_bytes, old_path_bytes))
        .collect()
}

fn read_bounded_file_bytes(
    full_path: &Path,
    display_path: &str,
    max_bytes: usize,
) -> Result<(Vec<u8>, bool), CommandError> {
    let file = File::open(full_path).map_err(|error| {
        CommandError::internal(format!(
            "Failed to open untracked file `{display_path}`: {error}"
        ))
    })?;
    let limit = u64::try_from(max_bytes)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    let mut bytes = Vec::new();
    file.take(limit).read_to_end(&mut bytes).map_err(|error| {
        CommandError::internal(format!(
            "Failed to read untracked file `{display_path}`: {error}"
        ))
    })?;

    let mut bytes_truncated = false;
    if bytes.len() > max_bytes {
        bytes.truncate(max_bytes);
        bytes_truncated = true;
    }
    Ok((bytes, bytes_truncated))
}

fn build_untracked_text_hunks(
    bytes: &[u8],
    bytes_truncated: bool,
    max_lines: usize,
) -> (Vec<DiffHunk>, u32, bool) {
    let mut lines = Vec::new();
    let mut lines_truncated = false;
    if !bytes.is_empty() {
        let content = bytes.strip_suffix(b"\n").unwrap_or(bytes);
        for (idx, raw_line) in content.split(|&byte| byte == b'\n').enumerate() {
            if idx >= max_lines {
                lines_truncated = true;
                break;
            }
            let line_no = u32::try_from(idx + 1).unwrap_or(u32::MAX);
            lines.push(DiffLine {
                kind: DiffLineKind::Addition,
                old_line: None,
                new_line: Some(line_no),
                text: String::from_utf8_lossy(raw_line).into_owned(),
            });
        }
        if !bytes_truncated && !lines_truncated && !bytes.ends_with(b"\n") {
            lines.push(DiffLine {
                kind: DiffLineKind::NoNewline,
                old_line: None,
                new_line: None,
                text: "\\ No newline at end of file".to_owned(),
            });
        }
    }

    let is_truncated = bytes_truncated || lines_truncated;
    let added_count = u32::try_from(
        lines
            .iter()
            .filter(|line| line.kind == DiffLineKind::Addition)
            .count(),
    )
    .unwrap_or(u32::MAX);
    let hunks = if lines.is_empty() {
        Vec::new()
    } else {
        vec![DiffHunk {
            header: format!("@@ -0,0 +1,{added_count} @@"),
            old_start: 0,
            old_count: 0,
            new_start: 1,
            new_count: added_count,
            lines,
        }]
    };
    (hunks, added_count, is_truncated)
}

fn read_untracked_file_diff(
    repo_path: &Path,
    path_bytes: &[u8],
    max_bytes: usize,
    max_lines: usize,
) -> Result<WorkingCopyFileDiff, CommandError> {
    let rel_path = validate_relative_path_bytes(path_bytes)?;
    let full_path = repo_path.join(rel_path);
    let display_path = String::from_utf8_lossy(path_bytes).into_owned();

    let meta = fs::symlink_metadata(&full_path).map_err(|error| {
        CommandError::internal(format!(
            "Failed to inspect untracked file `{display_path}`: {error}"
        ))
    })?;

    if !meta.file_type().is_file() {
        let mode = meta.file_type().is_symlink().then(|| "120000".to_owned());
        return Ok(WorkingCopyFileDiff {
            side: WorkingCopySide::Unstaged,
            diff: FileDiff {
                path: display_path,
                old_path: None,
                status: FileChangeStatus::Added,
                is_binary: false,
                additions: Some(0),
                deletions: Some(0),
                old_mode: None,
                new_mode: mode,
                is_truncated: false,
                hunks: Vec::new(),
            },
            is_untracked: true,
            is_conflicted: false,
            can_stage_lines: false,
            diff_fingerprint: String::new(),
        });
    }

    let (bytes, bytes_truncated) = read_bounded_file_bytes(&full_path, &display_path, max_bytes)?;
    let is_binary = bytes[..bytes.len().min(8000)].contains(&0);
    if is_binary {
        return Ok(WorkingCopyFileDiff {
            side: WorkingCopySide::Unstaged,
            diff: FileDiff {
                path: display_path,
                old_path: None,
                status: FileChangeStatus::Added,
                is_binary: true,
                additions: None,
                deletions: None,
                old_mode: None,
                new_mode: None,
                is_truncated: false,
                hunks: Vec::new(),
            },
            is_untracked: true,
            is_conflicted: false,
            can_stage_lines: false,
            diff_fingerprint: String::new(),
        });
    }

    let (hunks, added_count, is_truncated) =
        build_untracked_text_hunks(&bytes, bytes_truncated, max_lines);

    Ok(WorkingCopyFileDiff {
        side: WorkingCopySide::Unstaged,
        diff: FileDiff {
            path: display_path,
            old_path: None,
            status: FileChangeStatus::Added,
            is_binary: false,
            additions: (!is_truncated).then_some(added_count),
            deletions: Some(0),
            old_mode: None,
            new_mode: None,
            is_truncated,
            hunks,
        },
        is_untracked: true,
        is_conflicted: false,
        can_stage_lines: false,
        diff_fingerprint: String::new(),
    })
}

/// Reads the structured unified diff (or binary/untracked/conflicted summary)
/// for one entry in the working copy (AC-020, AC-021, AC-022).
pub(crate) fn read_working_copy_file_diff(
    runner: &ProcessRunner,
    repo_path: &Path,
    side: WorkingCopySide,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
) -> Result<WorkingCopyFileDiff, CommandError> {
    read_working_copy_file_diff_with_limits(
        runner,
        repo_path,
        side,
        path_bytes,
        old_path_bytes,
        MAX_DIFF_BYTES,
        MAX_DIFF_LINES,
    )
}

pub(crate) fn read_working_copy_file_diff_with_limits(
    runner: &ProcessRunner,
    repo_path: &Path,
    side: WorkingCopySide,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
    max_bytes: usize,
    max_lines: usize,
) -> Result<WorkingCopyFileDiff, CommandError> {
    if path_bytes.is_empty() {
        return Err(CommandError::internal("File path must not be empty."));
    }

    let status_args = build_scoped_status_args(path_bytes, old_path_bytes);
    let status_output = runner.run_git(repo_path, GitRunMode::Read, status_args)?;
    let (status_entries, _) = parse_status_v2_z(&status_output.stdout)?;

    if status_entries
        .iter()
        .any(|entry| entry.path_bytes == path_bytes && entry.conflicted)
    {
        return Ok(WorkingCopyFileDiff {
            side,
            diff: FileDiff {
                path: String::from_utf8_lossy(path_bytes).into_owned(),
                old_path: old_path_bytes.map(|bytes| String::from_utf8_lossy(bytes).into_owned()),
                status: FileChangeStatus::Modified,
                is_binary: false,
                additions: None,
                deletions: None,
                old_mode: None,
                new_mode: None,
                is_truncated: false,
                hunks: Vec::new(),
            },
            is_untracked: false,
            is_conflicted: true,
            can_stage_lines: false,
            diff_fingerprint: String::new(),
        });
    }

    if side == WorkingCopySide::Unstaged
        && status_entries.iter().any(|entry| {
            entry.path_bytes == path_bytes
                && entry.side == WorkingCopySide::Unstaged
                && entry.change_type == WorkingCopyChangeType::Untracked
        })
    {
        return read_untracked_file_diff(repo_path, path_bytes, max_bytes, max_lines);
    }

    read_tracked_working_copy_diff(
        runner,
        repo_path,
        side,
        path_bytes,
        old_path_bytes,
        max_bytes,
        max_lines,
    )
}

fn resolve_display_old_path(
    matched_old: Option<String>,
    stat_old: Option<&[u8]>,
    path_bytes: &[u8],
) -> Option<String> {
    matched_old.or_else(|| {
        stat_old
            .filter(|&old| old != path_bytes)
            .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
    })
}

fn read_tracked_working_copy_diff(
    runner: &ProcessRunner,
    repo_path: &Path,
    side: WorkingCopySide,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
    max_bytes: usize,
    max_lines: usize,
) -> Result<WorkingCopyFileDiff, CommandError> {
    let stat_old = old_path_bytes;
    let stat_args =
        build_working_copy_diff_args(side, path_bytes, stat_old, &["--raw", "--numstat", "-z"]);
    let stat_output = runner.run_git(repo_path, GitRunMode::Read, stat_args)?;
    let stats = parse_raw_and_numstat_z(&stat_output.stdout)?;
    let matched = select_matching_stat(stats, path_bytes, stat_old).ok_or_else(|| {
        CommandError::internal(format!(
            "No {} changes found for `{}`.",
            match side {
                WorkingCopySide::Staged => "staged",
                WorkingCopySide::Unstaged => "unstaged",
            },
            String::from_utf8_lossy(path_bytes)
        ))
    })?;

    let old_path = resolve_display_old_path(matched.file.old_path, stat_old, path_bytes);

    if matched.file.is_binary {
        return Ok(WorkingCopyFileDiff {
            side,
            diff: FileDiff {
                path: matched.file.path,
                old_path,
                status: matched.file.status,
                is_binary: true,
                additions: None,
                deletions: None,
                old_mode: matched.old_mode,
                new_mode: matched.new_mode,
                is_truncated: false,
                hunks: Vec::new(),
            },
            is_untracked: false,
            is_conflicted: false,
            can_stage_lines: false,
            diff_fingerprint: String::new(),
        });
    }

    let patch_args = build_working_copy_diff_args(
        side,
        path_bytes,
        stat_old,
        &[
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "-U3",
            "-p",
        ],
    );
    let patch_output =
        runner.run_git_stdout_capped(repo_path, GitRunMode::Read, patch_args, max_bytes)?;
    let sections = parse_raw_unified_diff_sections(&patch_output.stdout, max_lines)?;
    let matched_sections = collect_matching_raw_sections(sections, path_bytes, stat_old);
    let lines_truncated = matched_sections.iter().any(|section| section.is_truncated);
    let hunks: Vec<DiffHunk> = matched_sections
        .into_iter()
        .flat_map(|section| section.to_diff_hunks())
        .collect();
    let is_truncated = patch_output.truncated || lines_truncated;
    let fingerprint = if is_truncated {
        String::new()
    } else {
        diff_fingerprint(&patch_output.stdout)
    };
    let is_special_mode = matches!(matched.old_mode.as_deref(), Some("120000" | "160000"))
        || matches!(matched.new_mode.as_deref(), Some("120000" | "160000"));
    let is_unstaged_rename =
        side == WorkingCopySide::Unstaged && stat_old.is_some_and(|old| old != path_bytes);
    let has_selectable_lines = hunks.iter().any(|hunk| {
        hunk.lines
            .iter()
            .any(|line| matches!(line.kind, DiffLineKind::Addition | DiffLineKind::Deletion))
    });
    let can_stage_lines =
        !is_truncated && !is_special_mode && !is_unstaged_rename && has_selectable_lines;

    Ok(WorkingCopyFileDiff {
        side,
        diff: FileDiff {
            path: matched.file.path,
            old_path,
            status: matched.file.status,
            is_binary: false,
            additions: matched.file.additions,
            deletions: matched.file.deletions,
            old_mode: matched.old_mode,
            new_mode: matched.new_mode,
            is_truncated,
            hunks,
        },
        is_untracked: false,
        is_conflicted: false,
        can_stage_lines,
        diff_fingerprint: fingerprint,
    })
}

fn ensure_index_path_safe(
    runner: &ProcessRunner,
    repo_path: &Path,
    target_path: &[u8],
    ignored_paths: &[&[u8]],
) -> Result<(), CommandError> {
    let clean = target_path.strip_suffix(b"/").unwrap_or(target_path);
    if clean.is_empty() {
        return Ok(());
    }
    let mut ls_args = vec![
        OsString::from("ls-files"),
        OsString::from("--stage"),
        OsString::from("-z"),
        OsString::from("--"),
    ];
    for (idx, &byte) in clean.iter().enumerate() {
        if byte == b'/' && idx > 0 {
            ls_args.push(make_pathspec(b":(literal)", &clean[..idx], b""));
        }
    }
    ls_args.push(make_pathspec(b":(literal)", clean, b""));
    let ls_output = runner.run_git(repo_path, GitRunMode::Read, ls_args)?;
    for record in ls_output
        .stdout
        .split(|&byte| byte == 0)
        .filter(|entry| !entry.is_empty())
    {
        let Some(tab) = record.iter().position(|&byte| byte == b'\t') else {
            return Err(CommandError::internal(
                "Malformed git ls-files --stage output.",
            ));
        };
        let entry = &record[tab + 1..];
        // The index can become unmerged between the last UI refresh and this action.
        if (entry == clean || ignored_paths.contains(&entry)) && !record[..tab].ends_with(b" 0") {
            return Err(CommandError::internal(format!(
                "Resolve conflicts in `{}` before changing its staging state.",
                String::from_utf8_lossy(entry),
            )));
        }
        let is_ancestor = clean.starts_with(entry) && clean.get(entry.len()).copied() == Some(b'/');
        let is_descendant =
            entry.starts_with(clean) && entry.get(clean.len()).copied() == Some(b'/');
        if (is_ancestor || is_descendant) && !ignored_paths.contains(&entry) {
            return Err(CommandError::internal(format!(
                "Cannot update `{}` in the index while `{}` is staged.",
                String::from_utf8_lossy(clean),
                String::from_utf8_lossy(entry),
            )));
        }
    }
    Ok(())
}

fn parse_ls_tree_head_blob<'a>(
    stdout: &'a [u8],
    expected_path: &[u8],
) -> Option<(&'a [u8], &'a [u8])> {
    let record = stdout
        .split(|&byte| byte == 0)
        .find(|record| !record.is_empty())?;
    let tab_pos = record.iter().position(|&byte| byte == b'\t')?;
    let meta = &record[..tab_pos];
    let path = &record[tab_pos + 1..];
    if path != expected_path {
        return None;
    }
    let mut parts = meta.split(|&byte| byte == b' ');
    let mode = parts.next()?;
    let obj_type = parts.next()?;
    let oid = parts.next()?;
    if parts.next().is_some() || obj_type == b"tree" || mode.is_empty() || oid.is_empty() {
        return None;
    }
    Some((mode, oid))
}

fn unstage_df_boundary_rename_atomically(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
    old_path_bytes: &[u8],
) -> Result<(), CommandError> {
    ensure_index_path_safe(runner, repo_path, old_path_bytes, &[path_bytes])?;
    let ls_tree_args = [
        OsString::from("ls-tree"),
        OsString::from("-z"),
        OsString::from("HEAD"),
        OsString::from("--"),
        make_pathspec(b":(literal)", old_path_bytes, b""),
    ];
    let ls_tree_out = runner.run_git(repo_path, GitRunMode::Read, ls_tree_args)?;
    let (mode, oid) =
        parse_ls_tree_head_blob(&ls_tree_out.stdout, old_path_bytes).ok_or_else(|| {
            CommandError::internal(format!(
                "Cannot unstage `{}` because `{}` is not a file in HEAD.",
                String::from_utf8_lossy(path_bytes),
                String::from_utf8_lossy(old_path_bytes),
            ))
        })?;

    let mut stdin_payload =
        Vec::with_capacity(mode.len() + oid.len() + path_bytes.len() + old_path_bytes.len() + 64);
    stdin_payload.extend_from_slice(b"0 0000000000000000000000000000000000000000\t");
    stdin_payload.extend_from_slice(path_bytes);
    stdin_payload.push(0);
    stdin_payload.extend_from_slice(mode);
    stdin_payload.push(b' ');
    stdin_payload.extend_from_slice(oid);
    stdin_payload.extend_from_slice(b" 0\t");
    stdin_payload.extend_from_slice(old_path_bytes);
    stdin_payload.push(0);

    runner.run_git_with_stdin(
        repo_path,
        GitRunMode::Mutation,
        ["update-index", "-z", "--index-info"],
        &stdin_payload,
    )?;
    Ok(())
}

/// Stages an entire working-copy file (`git add -- :(literal)<path>`),
/// excluding directory descendants, protecting file/directory index neighbors,
/// and honoring both endpoints of unstaged renames (AC-019).
pub(crate) fn stage_file(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
) -> Result<(), CommandError> {
    if path_bytes.is_empty() {
        return Err(CommandError::internal("File path must not be empty."));
    }
    let normalized_path = path_bytes.strip_suffix(b"/").unwrap_or(path_bytes);
    if normalized_path.is_empty() {
        return Err(CommandError::internal("File path must not be empty."));
    }
    let rename_old = old_path_bytes
        .map(|old| old.strip_suffix(b"/").unwrap_or(old))
        .filter(|&old| !old.is_empty() && old != normalized_path);

    if let Some(old) = rename_old {
        ensure_index_path_safe(runner, repo_path, old, &[normalized_path])?;
        ensure_index_path_safe(runner, repo_path, normalized_path, &[old])?;
    } else {
        ensure_index_path_safe(runner, repo_path, normalized_path, &[])?;
    }

    let raw_old = old_path_bytes.filter(|&old| !old.is_empty() && old != path_bytes);
    let mut args = vec![OsString::from("add"), OsString::from("--")];
    if let Some(old) = raw_old {
        push_literal_pathspec(&mut args, old, Some(path_bytes));
    }
    push_literal_pathspec(&mut args, path_bytes, raw_old);
    runner.run_git(repo_path, GitRunMode::Mutation, args)?;
    Ok(())
}

/// Unstages an entire staged file, leaving the working tree untouched (AC-019).
/// Uses `git restore --staged` when `HEAD` exists, and `git rm -f --cached` on
/// an unborn branch where `HEAD` does not exist yet.
pub(crate) fn unstage_file(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
) -> Result<(), CommandError> {
    if path_bytes.is_empty() {
        return Err(CommandError::internal("File path must not be empty."));
    }
    let head_check = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
    )?;

    if head_check.success {
        let rename_old = old_path_bytes.filter(|&old| old != path_bytes);
        let crosses_dir_boundary = rename_old.is_some_and(|old| {
            !should_exclude_descendants(old, Some(path_bytes))
                || !should_exclude_descendants(path_bytes, Some(old))
        });
        if let Some(old) = rename_old
            && crosses_dir_boundary
        {
            return unstage_df_boundary_rename_atomically(runner, repo_path, path_bytes, old);
        }
        ensure_index_path_safe(runner, repo_path, path_bytes, &[])?;
        if let Some(old) = rename_old {
            ensure_index_path_safe(runner, repo_path, old, &[])?;
        }
        let mut args = vec![
            OsString::from("restore"),
            OsString::from("--staged"),
            OsString::from("--"),
        ];
        if let Some(old) = rename_old {
            args.push(make_pathspec(b":(literal)", old, b""));
        }
        args.push(make_pathspec(b":(literal)", path_bytes, b""));
        runner.run_git(repo_path, GitRunMode::Mutation, args)?;
    } else {
        let args = [
            OsString::from("rm"),
            OsString::from("-f"),
            OsString::from("--cached"),
            OsString::from("--quiet"),
            OsString::from("--"),
            make_pathspec(b":(literal)", path_bytes, b""),
        ];
        runner.run_git(repo_path, GitRunMode::Mutation, args)?;
    }

    Ok(())
}

/// Stages selected changed lines from an unstaged text file's diff (AC-020).
pub(crate) fn stage_lines(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
    selected_lines: &[DiffLineRef],
    expected_fingerprint: &str,
) -> Result<(), CommandError> {
    if path_bytes.is_empty() {
        return Err(CommandError::internal("File path must not be empty."));
    }
    if selected_lines.is_empty() {
        return Err(CommandError::internal(
            "Select at least one changed line to stage.",
        ));
    }
    if expected_fingerprint.is_empty() {
        return Err(CommandError::internal(
            "Line staging is not available for this file.",
        ));
    }

    let patch_args = build_working_copy_diff_args(
        WorkingCopySide::Unstaged,
        path_bytes,
        None,
        &[
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "-U3",
            "-p",
        ],
    );
    let patch_output =
        runner.run_git_stdout_capped(repo_path, GitRunMode::Read, patch_args, MAX_DIFF_BYTES)?;
    if patch_output.truncated {
        return Err(CommandError::internal(
            "The diff is too large for line staging. Stage the whole file instead.",
        ));
    }
    if diff_fingerprint(&patch_output.stdout) != expected_fingerprint {
        return Err(CommandError::internal(
            "The file changed since its diff was loaded. Review the updated diff and try again.",
        ));
    }

    let sections = parse_raw_unified_diff_sections(&patch_output.stdout, MAX_DIFF_LINES)?;
    let section = collect_matching_raw_sections(sections, path_bytes, None)
        .into_iter()
        .next()
        .ok_or_else(|| {
            CommandError::internal(format!(
                "No unstaged diff section found for `{}`.",
                String::from_utf8_lossy(path_bytes)
            ))
        })?;
    if section.is_truncated {
        return Err(CommandError::internal(
            "The diff is too large for line staging. Stage the whole file instead.",
        ));
    }

    let patch =
        build_selected_lines_patch(&section, path_bytes, selected_lines, PatchDirection::Stage)?;
    runner.run_git_with_stdin(
        repo_path,
        GitRunMode::Mutation,
        ["apply", "--cached", "--whitespace=nowarn", "-"],
        &patch,
    )?;
    Ok(())
}

/// Unstages selected changed lines from a staged text file's diff (AC-021).
pub(crate) fn unstage_lines(
    runner: &ProcessRunner,
    repo_path: &Path,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
    selected_lines: &[DiffLineRef],
    expected_fingerprint: &str,
) -> Result<(), CommandError> {
    if path_bytes.is_empty() {
        return Err(CommandError::internal("File path must not be empty."));
    }
    if selected_lines.is_empty() {
        return Err(CommandError::internal(
            "Select at least one changed line to unstage.",
        ));
    }
    if expected_fingerprint.is_empty() {
        return Err(CommandError::internal(
            "Line unstaging is not available for this file.",
        ));
    }

    let patch_args = build_working_copy_diff_args(
        WorkingCopySide::Staged,
        path_bytes,
        old_path_bytes,
        &[
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "-U3",
            "-p",
        ],
    );
    let patch_output =
        runner.run_git_stdout_capped(repo_path, GitRunMode::Read, patch_args, MAX_DIFF_BYTES)?;
    if patch_output.truncated {
        return Err(CommandError::internal(
            "The diff is too large for line unstaging. Unstage the whole file instead.",
        ));
    }
    if diff_fingerprint(&patch_output.stdout) != expected_fingerprint {
        return Err(CommandError::internal(
            "The staged diff changed since it was loaded. Review the updated diff and try again.",
        ));
    }

    let sections = parse_raw_unified_diff_sections(&patch_output.stdout, MAX_DIFF_LINES)?;
    let section = collect_matching_raw_sections(sections, path_bytes, old_path_bytes)
        .into_iter()
        .next()
        .ok_or_else(|| {
            CommandError::internal(format!(
                "No staged diff section found for `{}`.",
                String::from_utf8_lossy(path_bytes)
            ))
        })?;
    if section.is_truncated {
        return Err(CommandError::internal(
            "The diff is too large for line unstaging. Unstage the whole file instead.",
        ));
    }

    let patch = build_selected_lines_patch(
        &section,
        path_bytes,
        selected_lines,
        PatchDirection::Unstage,
    )?;
    runner.run_git_with_stdin(
        repo_path,
        GitRunMode::Mutation,
        ["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"],
        &patch,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::error::FailureClass;
    use crate::git::status::read_working_copy_status;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::sync::Arc;
    use tempfile::TempDir;

    fn real_git_runner() -> ProcessRunner {
        let env = ShellEnv::detect();
        assert!(env.executable(ExecutableKind::Git).is_some());
        ProcessRunner::new(Arc::new(env))
    }

    fn git_run<I, S>(runner: &ProcessRunner, dir: &Path, args: I) -> Vec<u8>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        runner
            .run_git(dir, GitRunMode::Mutation, args)
            .expect("git command succeeds")
            .stdout
    }

    fn init_repo(runner: &ProcessRunner, dir: &Path) {
        fs::create_dir_all(dir).expect("create repo dir");
        git_run(runner, dir, ["init", "-b", "main"]);
        git_run(runner, dir, ["config", "core.hooksPath", "/dev/null"]);
        git_run(runner, dir, ["config", "commit.gpgsign", "false"]);
        git_run(runner, dir, ["config", "user.name", "Canopy Test"]);
        git_run(runner, dir, ["config", "user.email", "test@example.com"]);
    }

    fn commit_file(runner: &ProcessRunner, dir: &Path, path: &str, bytes: &[u8], msg: &str) {
        let full = dir.join(path);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("create parent dirs");
        }
        fs::write(&full, bytes).expect("write file");
        git_run(runner, dir, ["add", "--", path]);
        git_run(runner, dir, ["commit", "-m", msg]);
    }

    #[test]
    fn ordinary_file_actions_preserve_unmerged_entries_after_a_stale_status() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path();
        init_repo(&runner, repo);
        commit_file(&runner, repo, "a.txt", b"one\n", "base");
        commit_file(&runner, repo, "a.txt", b"two\n", "edit");
        let ours = git_run(&runner, repo, ["rev-parse", "HEAD:a.txt"]);
        let theirs = git_run(&runner, repo, ["rev-parse", "HEAD^:a.txt"]);
        let entries = format!(
            "100644 {} 2\ta.txt\n100644 {} 3\ta.txt\n",
            String::from_utf8_lossy(&ours).trim(),
            String::from_utf8_lossy(&theirs).trim()
        );
        git_run(&runner, repo, ["rm", "--cached", "a.txt"]);
        runner
            .run_git_with_stdin(
                repo,
                GitRunMode::Mutation,
                ["update-index", "--index-info"],
                entries.as_bytes(),
            )
            .expect("write unmerged entries");
        let before = git_run(&runner, repo, ["ls-files", "-u"]);
        assert_eq!(before, entries.as_bytes());
        stage_file(&runner, repo, b"a.txt", None).expect_err("cannot resolve by staging");
        unstage_file(&runner, repo, b"a.txt", None).expect_err("cannot discard conflict stages");
        assert_eq!(git_run(&runner, repo, ["ls-files", "-u"]), before);

        // A stale rename from a.txt to a.txt/child uses the atomic index update.
        let renamed = entries.replace("a.txt", "a.txt/child");
        git_run(&runner, repo, ["rm", "--cached", "-f", "a.txt"]);
        runner
            .run_git_with_stdin(
                repo,
                GitRunMode::Mutation,
                ["update-index", "--index-info"],
                renamed.as_bytes(),
            )
            .expect("write unmerged rename destination");
        unstage_file(&runner, repo, b"a.txt/child", Some(b"a.txt"))
            .expect_err("cannot discard conflict stages at the destination");
        assert_eq!(
            git_run(&runner, repo, ["ls-files", "-u"]),
            renamed.as_bytes()
        );
    }

    #[test]
    fn whole_file_stage_and_unstage_match_git_add_and_restore_including_special_cases() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");

        // Unborn repository whole-file stage & unstage (AC-019).
        let unborn_dir = temp.path().join("unborn");
        init_repo(&runner, &unborn_dir);
        fs::write(unborn_dir.join("first.txt"), "one\n").expect("write first");
        stage_file(&runner, &unborn_dir, b"first.txt", None).expect("stage on unborn");
        let unborn_staged = read_working_copy_status(&runner, &unborn_dir).expect("status");
        assert_eq!(unborn_staged.entries.len(), 1);
        assert_eq!(unborn_staged.entries[0].side, WorkingCopySide::Staged);
        assert_eq!(
            unborn_staged.entries[0].change_type,
            WorkingCopyChangeType::Added
        );
        // Modifying the working file after staging on an unborn branch still unstages cleanly and keeps edits.
        fs::write(unborn_dir.join("first.txt"), "two\n").expect("edit first after stage");
        unstage_file(&runner, &unborn_dir, b"first.txt", None).expect("unstage on unborn");
        assert_eq!(
            fs::read(unborn_dir.join("first.txt")).expect("read preserved edit"),
            b"two\n"
        );
        let unborn_unstaged = read_working_copy_status(&runner, &unborn_dir).expect("status");
        assert_eq!(unborn_unstaged.entries[0].side, WorkingCopySide::Unstaged);
        assert_eq!(
            unborn_unstaged.entries[0].change_type,
            WorkingCopyChangeType::Untracked
        );

        // Normal repo: modified, deleted, renamed, special pathspec chars.
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        commit_file(&runner, &repo, "a.txt", b"1\n2\n3\n", "init");
        commit_file(&runner, &repo, "weird[1]*.txt", b"hello\n", "weird");
        commit_file(
            &runner,
            &repo,
            "rename-src.txt",
            b"r1\nr2\nr3\nr4\n",
            "rename",
        );

        fs::write(repo.join("a.txt"), b"1\n2b\n3\n").expect("modify a");
        fs::remove_file(repo.join("weird[1]*.txt")).expect("delete weird");
        fs::rename(repo.join("rename-src.txt"), repo.join("rename-dst.txt")).expect("rename");

        stage_file(&runner, &repo, b"a.txt", None).expect("stage a");
        stage_file(&runner, &repo, b"weird[1]*.txt", None).expect("stage deleted weird");
        stage_file(&runner, &repo, b"rename-src.txt", None).expect("stage rename src");
        stage_file(&runner, &repo, b"rename-dst.txt", None).expect("stage rename dst");

        let status = read_working_copy_status(&runner, &repo).expect("status");
        assert!(
            status
                .entries
                .iter()
                .all(|e| e.side == WorkingCopySide::Staged),
            "all entries must be staged: {:?}",
            status.entries
        );

        // Unstage rename restores both paths cleanly without touching working tree.
        unstage_file(&runner, &repo, b"rename-dst.txt", Some(b"rename-src.txt"))
            .expect("unstage rename");
        assert!(repo.join("rename-dst.txt").exists());
        assert!(!repo.join("rename-src.txt").exists());

        unstage_file(&runner, &repo, b"a.txt", None).expect("unstage a");
        unstage_file(&runner, &repo, b"weird[1]*.txt", None).expect("unstage deleted weird");

        // Compare final index tree against `git restore --staged` baseline.
        let cached = git_run(&runner, &repo, ["diff", "--cached"]);
        assert!(cached.is_empty(), "index should be clean vs HEAD");
    }

    #[test]
    fn stages_and_unstages_lines_and_keeps_other_changes_in_place() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        commit_file(
            &runner,
            &repo,
            "file.txt",
            b"1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n",
            "init",
        );

        fs::write(
            repo.join("file.txt"),
            b"1\n2-edit\n3\n4\n5\n6\n7\n8\n9\n10\n11-edit\n11-extra\n12\n",
        )
        .expect("modify file");

        let unstaged = read_working_copy_file_diff(
            &runner,
            &repo,
            WorkingCopySide::Unstaged,
            b"file.txt",
            None,
        )
        .expect("read unstaged diff");
        assert!(unstaged.can_stage_lines);
        assert_eq!(unstaged.diff.hunks.len(), 2);

        // Stage only `-2` (hunk 0, idx 1) and `+11-extra` in hunk 1.
        let extra_idx = u32::try_from(
            unstaged.diff.hunks[1]
                .lines
                .iter()
                .position(|l| l.kind == DiffLineKind::Addition && l.text == "11-extra")
                .expect("+11-extra line"),
        )
        .expect("u32");
        stage_lines(
            &runner,
            &repo,
            b"file.txt",
            &[
                DiffLineRef {
                    hunk_index: 0,
                    line_index: 1,
                },
                DiffLineRef {
                    hunk_index: 1,
                    line_index: extra_idx,
                },
            ],
            &unstaged.diff_fingerprint,
        )
        .expect("stage selected lines");

        let cached_after_stage = String::from_utf8_lossy(&git_run(
            &runner,
            &repo,
            ["diff", "--cached", "--unified=3", "--", "file.txt"],
        ))
        .into_owned();
        assert!(cached_after_stage.contains("-2\n 3\n"));
        assert!(!cached_after_stage.contains("+2-edit"));
        assert!(cached_after_stage.contains(" 11\n+11-extra\n 12\n"));
        assert!(!cached_after_stage.contains("+11-edit"));

        // Working tree remains completely untouched.
        assert_eq!(
            fs::read(repo.join("file.txt")).expect("read worktree"),
            b"1\n2-edit\n3\n4\n5\n6\n7\n8\n9\n10\n11-edit\n11-extra\n12\n"
        );

        // Now read staged diff and unstage `-2` (hunk 0, idx 1), leaving `+11-extra` staged (AC-021).
        let staged =
            read_working_copy_file_diff(&runner, &repo, WorkingCopySide::Staged, b"file.txt", None)
                .expect("read staged diff");
        assert!(staged.can_stage_lines);
        unstage_lines(
            &runner,
            &repo,
            b"file.txt",
            None,
            &[DiffLineRef {
                hunk_index: 0,
                line_index: 1,
            }],
            &staged.diff_fingerprint,
        )
        .expect("unstage selected line");

        let cached_after_unstage = String::from_utf8_lossy(&git_run(
            &runner,
            &repo,
            ["diff", "--cached", "--unified=3", "--", "file.txt"],
        ))
        .into_owned();
        assert!(!cached_after_unstage.contains("-2\n"));
        assert!(cached_after_unstage.contains(" 11\n+11-extra\n 12\n"));
        assert_eq!(
            fs::read(repo.join("file.txt")).expect("read worktree"),
            b"1\n2-edit\n3\n4\n5\n6\n7\n8\n9\n10\n11-edit\n11-extra\n12\n"
        );
    }

    #[test]
    fn handles_no_newline_files_and_newly_added_and_renamed_line_unstaging() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        commit_file(&runner, &repo, "eof.txt", b"a\nb", "no newline init");
        commit_file(&runner, &repo, "orig.txt", b"1\n2\n3\n4\n5\n6\n", "orig");

        // Stage only `+c` from `a\nb` -> `a\nb\nc\n`.
        fs::write(repo.join("eof.txt"), b"a\nb\nc\n").expect("write eof");
        let eof_unstaged = read_working_copy_file_diff(
            &runner,
            &repo,
            WorkingCopySide::Unstaged,
            b"eof.txt",
            None,
        )
        .expect("read eof unstaged");
        let plus_c_idx = u32::try_from(
            eof_unstaged.diff.hunks[0]
                .lines
                .iter()
                .position(|l| l.kind == DiffLineKind::Addition && l.text == "c")
                .expect("+c line"),
        )
        .expect("u32");
        stage_lines(
            &runner,
            &repo,
            b"eof.txt",
            &[DiffLineRef {
                hunk_index: 0,
                line_index: plus_c_idx,
            }],
            &eof_unstaged.diff_fingerprint,
        )
        .expect("stage +c on no-newline file");
        assert_eq!(git_run(&runner, &repo, ["show", ":eof.txt"]), b"a\nb\nc\n");

        // Newly added file: partial unstage keeps remaining lines staged; full unstage removes from index.
        fs::write(repo.join("brand-new.txt"), b"x\ny\nz\n").expect("write brand-new");
        stage_file(&runner, &repo, b"brand-new.txt", None).expect("stage brand-new");
        let new_staged = read_working_copy_file_diff(
            &runner,
            &repo,
            WorkingCopySide::Staged,
            b"brand-new.txt",
            None,
        )
        .expect("read staged new");
        unstage_lines(
            &runner,
            &repo,
            b"brand-new.txt",
            None,
            &[DiffLineRef {
                hunk_index: 0,
                line_index: 1,
            }],
            &new_staged.diff_fingerprint,
        )
        .expect("partial unstage new");
        assert_eq!(
            git_run(&runner, &repo, ["show", ":brand-new.txt"]),
            b"x\nz\n"
        );

        // Staged rename with edited line: unstaging the edited line keeps the rename intact.
        fs::remove_file(repo.join("orig.txt")).expect("remove orig");
        fs::write(repo.join("moved.txt"), b"1\n2-changed\n3\n4\n5\n6\n").expect("write moved");
        stage_file(&runner, &repo, b"orig.txt", None).expect("stage old removal");
        stage_file(&runner, &repo, b"moved.txt", None).expect("stage moved");
        let ren_staged = read_working_copy_file_diff(
            &runner,
            &repo,
            WorkingCopySide::Staged,
            b"moved.txt",
            Some(b"orig.txt"),
        )
        .expect("read staged rename");
        assert_eq!(ren_staged.diff.status, FileChangeStatus::Renamed);
        let edit_indices: Vec<DiffLineRef> = ren_staged.diff.hunks[0]
            .lines
            .iter()
            .enumerate()
            .filter(|(_, l)| matches!(l.kind, DiffLineKind::Addition | DiffLineKind::Deletion))
            .map(|(idx, _)| DiffLineRef {
                hunk_index: 0,
                line_index: u32::try_from(idx).expect("u32"),
            })
            .collect();
        unstage_lines(
            &runner,
            &repo,
            b"moved.txt",
            Some(b"orig.txt"),
            &edit_indices,
            &ren_staged.diff_fingerprint,
        )
        .expect("unstage rename edit lines");
        assert_eq!(
            git_run(&runner, &repo, ["show", ":moved.txt"]),
            b"1\n2\n3\n4\n5\n6\n"
        );
    }

    #[test]
    fn binary_and_untracked_files_offer_whole_file_staging_only_and_stale_fingerprint_fails() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        commit_file(&runner, &repo, "img.bin", &[0, 1, 2, 3], "bin");
        commit_file(&runner, &repo, "tracked.txt", b"a\nb\n", "tracked");

        fs::write(repo.join("img.bin"), [0, 1, 2, 9]).expect("modify bin");
        fs::write(repo.join("untracked.txt"), b"hello\nworld").expect("write untracked");
        fs::write(repo.join("tracked.txt"), b"a\nc\n").expect("modify tracked");

        let bin_diff = read_working_copy_file_diff(
            &runner,
            &repo,
            WorkingCopySide::Unstaged,
            b"img.bin",
            None,
        )
        .expect("read binary diff");
        assert!(bin_diff.diff.is_binary);
        assert!(!bin_diff.can_stage_lines);

        let untracked_diff = read_working_copy_file_diff(
            &runner,
            &repo,
            WorkingCopySide::Unstaged,
            b"untracked.txt",
            None,
        )
        .expect("read untracked diff");
        assert!(untracked_diff.is_untracked);
        assert!(!untracked_diff.can_stage_lines);
        assert_eq!(untracked_diff.diff.hunks.len(), 1);

        let stale_err = stage_lines(
            &runner,
            &repo,
            b"tracked.txt",
            &[DiffLineRef {
                hunk_index: 0,
                line_index: 1,
            }],
            "stale-fingerprint",
        )
        .expect_err("stale fingerprint must fail");
        assert!(stale_err.message.contains("changed since"));
    }

    #[test]
    fn staging_operations_report_index_lock_and_preserve_lock_file() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        commit_file(&runner, &repo, "a.txt", b"one\ntwo\n", "init");

        fs::write(repo.join("a.txt"), b"one\nthree\n").expect("modify a");
        let unstaged =
            read_working_copy_file_diff(&runner, &repo, WorkingCopySide::Unstaged, b"a.txt", None)
                .expect("read unstaged");
        let lock_path = repo.join(".git").join("index.lock");
        fs::write(&lock_path, "held by another process\n").expect("write index.lock");

        let stage_err = stage_file(&runner, &repo, b"a.txt", None).expect_err("stage_file locked");
        assert_eq!(
            stage_err.failure_class,
            FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            }
        );
        assert!(lock_path.exists());

        let line_err = stage_lines(
            &runner,
            &repo,
            b"a.txt",
            &[DiffLineRef {
                hunk_index: 0,
                line_index: 1,
            }],
            &unstaged.diff_fingerprint,
        )
        .expect_err("stage_lines locked");
        assert_eq!(
            line_err.failure_class,
            FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            }
        );
        assert!(lock_path.exists());
    }

    #[test]
    fn handles_file_dir_boundary_unstaged_rename_and_typechange() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        commit_file(&runner, &repo, "foo", b"original\n", "init foo");
        commit_file(&runner, &repo, "src.txt", b"a\nb\nc\n", "init src");

        // 1. Tracked file replaced by directory with child file: staging `foo` keeps `foo/bar` untracked.
        fs::remove_file(repo.join("foo")).expect("remove foo");
        fs::create_dir(repo.join("foo")).expect("mkdir foo");
        fs::write(repo.join("foo/bar"), b"child\n").expect("write child");
        // Refusing to stage `foo/bar` while `foo` still occupies the index protects staged `foo`.
        let parent_conflict = stage_file(&runner, &repo, b"foo/bar", None)
            .expect_err("must not silently evict parent foo from index");
        assert!(parent_conflict.message.contains("foo"));
        stage_file(&runner, &repo, b"foo", None).expect("stage deletion only");
        let status_dir = read_working_copy_status(&runner, &repo).expect("status after foo");
        assert!(status_dir.entries.iter().any(|entry| {
            entry.path == "foo"
                && entry.side == WorkingCopySide::Staged
                && entry.change_type == WorkingCopyChangeType::Deleted
        }));
        assert!(status_dir.entries.iter().any(|entry| {
            entry.path == "foo/bar"
                && entry.side == WorkingCopySide::Unstaged
                && entry.change_type == WorkingCopyChangeType::Untracked
        }));
        unstage_file(&runner, &repo, b"foo", None).expect("unstage foo deletion");

        // 2. Staged rename across file/dir boundary (`foo` -> `foo/foo`) without clobbering siblings.
        fs::remove_file(repo.join("foo/bar")).expect("remove child");
        fs::write(repo.join("foo/foo"), b"original\n").expect("write foo/foo");
        fs::write(repo.join("foo/other"), b"keep-staged\n").expect("write foo/other");
        git_run(&runner, &repo, ["add", "--", "foo/foo", "foo/other"]);
        let sibling_err = unstage_file(&runner, &repo, b"foo/foo", Some(b"foo"))
            .expect_err("must not silently unstage foo/other");
        assert!(sibling_err.message.contains("foo/other"));
        unstage_file(&runner, &repo, b"foo/other", None).expect("unstage sibling");
        unstage_file(&runner, &repo, b"foo/foo", Some(b"foo"))
            .expect("unstage D/F rename once sibling removed");
        assert_eq!(git_run(&runner, &repo, ["diff", "--cached"]), b"");

        // 3. Unstaged rename with intent-to-add (`git add -N`): stages both endpoints cleanly.
        fs::rename(repo.join("src.txt"), repo.join("dst.txt")).expect("rename src->dst");
        git_run(&runner, &repo, ["add", "-N", "--", "dst.txt"]);
        let unstaged_ren = read_working_copy_file_diff(
            &runner,
            &repo,
            WorkingCopySide::Unstaged,
            b"dst.txt",
            Some(b"src.txt"),
        )
        .expect("read unstaged rename diff");
        assert_eq!(unstaged_ren.diff.old_path.as_deref(), Some("src.txt"));
        assert!(!unstaged_ren.can_stage_lines);
        stage_file(&runner, &repo, b"dst.txt", Some(b"src.txt")).expect("stage unstaged rename");
        let after_ren = read_working_copy_status(&runner, &repo).expect("status after rename");
        assert!(after_ren.entries.iter().any(|entry| {
            entry.side == WorkingCopySide::Staged
                && entry.change_type == WorkingCopyChangeType::Renamed
                && entry.path == "dst.txt"
                && entry.old_path.as_deref() == Some("src.txt")
        }));
        assert!(
            !after_ren
                .entries
                .iter()
                .any(|entry| entry.side == WorkingCopySide::Unstaged && entry.path == "src.txt")
        );
        unstage_file(&runner, &repo, b"dst.txt", Some(b"src.txt")).expect("unstage dst rename");

        // 4. File type change (`foo` regular file -> symlink) shows both deletion & symlink target in diff.
        fs::remove_dir_all(repo.join("foo")).expect("remove foo dir");
        std::os::unix::fs::symlink("dst.txt", repo.join("foo")).expect("create symlink foo");
        let type_diff =
            read_working_copy_file_diff(&runner, &repo, WorkingCopySide::Unstaged, b"foo", None)
                .expect("read typechange diff");
        assert!(!type_diff.can_stage_lines);
        let lines: Vec<&str> = type_diff
            .diff
            .hunks
            .iter()
            .flat_map(|h| h.lines.iter().map(|l| l.text.as_str()))
            .collect();
        assert!(
            lines.contains(&"original"),
            "missing deleted content: {lines:?}"
        );
        assert!(
            lines.contains(&"dst.txt"),
            "missing symlink target: {lines:?}"
        );
    }

    #[test]
    fn handles_embedded_repository_entries_and_stale_df_unstage() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        commit_file(&runner, &repo, "root.txt", b"root\n", "init root");

        // Embedded git repository (`embedded/`) works for preview, staging, and unstaging.
        let embedded = repo.join("embedded");
        init_repo(&runner, &embedded);
        commit_file(&runner, &embedded, "inner.txt", b"inner\n", "init embedded");
        let emb_diff = read_working_copy_file_diff(
            &runner,
            &repo,
            WorkingCopySide::Unstaged,
            b"embedded/",
            None,
        )
        .expect("read embedded repo preview");
        assert!(emb_diff.is_untracked);
        assert!(!emb_diff.can_stage_lines);
        stage_file(&runner, &repo, b"embedded/", None).expect("stage embedded repo");
        let after_emb_stage =
            read_working_copy_status(&runner, &repo).expect("status after embedded stage");
        assert!(after_emb_stage.entries.iter().any(|entry| {
            entry.path == "embedded"
                && entry.side == WorkingCopySide::Staged
                && entry.change_type == WorkingCopyChangeType::Added
        }));
        unstage_file(&runner, &repo, b"embedded", None).expect("unstage embedded gitlink");
        let after_emb_unstage =
            read_working_copy_status(&runner, &repo).expect("status after embedded unstage");
        assert!(after_emb_unstage.entries.iter().any(|entry| {
            entry.path == "embedded/"
                && entry.side == WorkingCopySide::Unstaged
                && entry.change_type == WorkingCopyChangeType::Untracked
        }));

        // Stale D/F boundary rename (`df` -> `df/child`) after commit in terminal leaves index intact.
        commit_file(&runner, &repo, "df", b"file\n", "commit df");
        fs::remove_file(repo.join("df")).expect("rm df");
        fs::create_dir(repo.join("df")).expect("mkdir df");
        commit_file(&runner, &repo, "df/child", b"file\n", "commit df/child");
        let stale_err = unstage_file(&runner, &repo, b"df/child", Some(b"df"))
            .expect_err("stale D/F rename must fail cleanly");
        assert!(stale_err.message.contains("not a file in HEAD"));
        assert_eq!(git_run(&runner, &repo, ["diff", "--cached"]), b"");
    }
}
