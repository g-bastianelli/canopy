use std::ffi::OsString;
use std::os::unix::ffi::OsStringExt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::commit_detail::{FileChangeStatus, RawFileStat, parse_raw_and_numstat_z};
use crate::git::error::CommandError;
use crate::git::history::is_valid_commit_oid;
use crate::git::runner::{GitRunMode, ProcessRunner};

/// Safety cap on parsed diff lines per file so giant generated diffs cannot
/// freeze the backend or IPC payload.
pub(crate) const MAX_DIFF_LINES: usize = 50_000;

/// Safety cap on captured unified diff bytes per file (2 MiB) so a single giant
/// generated line cannot exhaust memory or stall the webview.
pub(crate) const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;

/// Kind of one line inside a unified diff hunk (AC-013; reused by I-011).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DiffLineKind {
    Context,
    Addition,
    Deletion,
    NoNewline,
}

/// One line inside a unified diff hunk (AC-013; reused by I-011).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub text: String,
}

/// One unified diff hunk starting with an `@@ ... @@` header (AC-013; reused by I-011).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub header: String,
    pub old_start: u32,
    pub old_count: u32,
    pub new_start: u32,
    pub new_count: u32,
    pub lines: Vec<DiffLine>,
}

/// Structured diff payload for a single changed file in a commit (AC-013, AC-014).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileChangeStatus,
    pub is_binary: bool,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
    pub old_mode: Option<String>,
    pub new_mode: Option<String>,
    pub is_truncated: bool,
    pub hunks: Vec<DiffHunk>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedDiffSection {
    pub(crate) rename_from: Option<Vec<u8>>,
    pub(crate) rename_to: Option<Vec<u8>>,
    pub(crate) old_header_path: Option<Vec<u8>>,
    pub(crate) new_header_path: Option<Vec<u8>>,
    pub(crate) hunks: Vec<DiffHunk>,
    pub(crate) is_truncated: bool,
}

#[derive(Default)]
struct HunkTracker {
    in_hunk: bool,
    allow_no_newline: bool,
    cur_old: u32,
    cur_new: u32,
    rem_old: u32,
    rem_new: u32,
}

impl HunkTracker {
    const fn has_remaining(&self) -> bool {
        self.in_hunk && (self.rem_old > 0 || self.rem_new > 0)
    }

    const fn finish_if_complete(&mut self) {
        if self.rem_old == 0 && self.rem_new == 0 {
            self.in_hunk = false;
        }
    }
}

fn parse_range_spec(spec: &str) -> Result<(u32, u32), CommandError> {
    if let Some((start_str, count_str)) = spec.split_once(',') {
        let start = start_str.parse::<u32>().map_err(|error| {
            CommandError::internal(format!("Invalid diff hunk start `{start_str}`: {error}"))
        })?;
        let count = count_str.parse::<u32>().map_err(|error| {
            CommandError::internal(format!("Invalid diff hunk count `{count_str}`: {error}"))
        })?;
        Ok((start, count))
    } else {
        let start = spec.parse::<u32>().map_err(|error| {
            CommandError::internal(format!("Invalid diff hunk start `{spec}`: {error}"))
        })?;
        Ok((start, 1))
    }
}

pub(crate) fn parse_hunk_header(line: &str) -> Option<Result<(u32, u32, u32, u32), CommandError>> {
    let rest = line.strip_prefix("@@ -")?;
    let (ranges_part, _context) = rest.split_once(" @@")?;
    let (old_spec, new_spec) = ranges_part.split_once(" +")?;
    Some((|| {
        let (old_start, old_count) = parse_range_spec(old_spec)?;
        let (new_start, new_count) = parse_range_spec(new_spec)?;
        Ok((old_start, old_count, new_start, new_count))
    })())
}

/// Decodes a Git C-quoted path (if wrapped in `"..."`) into its raw path bytes.
pub(crate) fn unquote_git_path(raw: &[u8]) -> Vec<u8> {
    let trimmed = raw.strip_suffix(b"\r").unwrap_or(raw);
    if trimmed.len() >= 2 && trimmed.starts_with(b"\"") && trimmed.ends_with(b"\"") {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut out = Vec::with_capacity(inner.len());
        let mut idx = 0;
        while idx < inner.len() {
            if inner[idx] == b'\\' && idx + 1 < inner.len() {
                idx += 1;
                match inner[idx] {
                    b'a' => out.push(0x07),
                    b'b' => out.push(0x08),
                    b't' => out.push(b'\t'),
                    b'n' => out.push(b'\n'),
                    b'v' => out.push(0x0b),
                    b'f' => out.push(0x0c),
                    b'r' => out.push(b'\r'),
                    b'\\' => out.push(b'\\'),
                    b'"' => out.push(b'"'),
                    d0 @ b'0'..=b'7'
                        if idx + 2 < inner.len()
                            && matches!(inner[idx + 1], b'0'..=b'7')
                            && matches!(inner[idx + 2], b'0'..=b'7') =>
                    {
                        let byte = ((d0 - b'0') << 6)
                            | ((inner[idx + 1] - b'0') << 3)
                            | (inner[idx + 2] - b'0');
                        out.push(byte);
                        idx += 2;
                    }
                    other => out.push(other),
                }
                idx += 1;
            } else {
                out.push(inner[idx]);
                idx += 1;
            }
        }
        return out;
    }
    trimmed.to_vec()
}

pub(crate) fn parse_diff_header_path(raw_value: &[u8], prefix: &[u8]) -> Option<Vec<u8>> {
    // Git appends a trailing `\t` on `---` / `+++` header lines for unquoted paths
    // containing spaces; real tabs inside filenames are C-quoted (`\t`).
    let without_cr = raw_value.strip_suffix(b"\r").unwrap_or(raw_value);
    let without_delim = without_cr.strip_suffix(b"\t").unwrap_or(without_cr);
    let unquoted = unquote_git_path(without_delim);
    if unquoted == b"/dev/null" {
        return None;
    }
    Some(unquoted.strip_prefix(prefix).unwrap_or(&unquoted).to_vec())
}

/// Parses one or more unified diff sections produced by `git diff-tree -p`
/// with `--src-prefix=a/ --dst-prefix=b/`.
pub(crate) fn parse_unified_diff_sections(
    bytes: &[u8],
    max_lines: usize,
) -> Result<Vec<ParsedDiffSection>, CommandError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }

    let mut sections: Vec<ParsedDiffSection> = Vec::new();
    let mut tracker = HunkTracker::default();
    let mut total_lines: usize = 0;

    let trimmed_bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    for raw_line in trimmed_bytes.split(|&byte| byte == b'\n') {
        let line = String::from_utf8_lossy(raw_line);
        let line_ref = line.as_ref();

        if tracker.has_remaining()
            && let Some(current) = sections.last_mut()
        {
            match parse_hunk_body_line(line_ref, current, &mut tracker, &mut total_lines, max_lines)
            {
                HunkLineOutcome::Appended => continue,
                HunkLineOutcome::LimitReached => {
                    current.is_truncated = true;
                    break;
                }
                HunkLineOutcome::NotHunkLine => {}
            }
        }

        if let Some(current) = sections.last_mut() {
            match try_append_no_newline(
                line_ref,
                current,
                &mut tracker,
                &mut total_lines,
                max_lines,
            ) {
                HunkLineOutcome::Appended => continue,
                HunkLineOutcome::LimitReached => {
                    current.is_truncated = true;
                    break;
                }
                HunkLineOutcome::NotHunkLine => {}
            }
        }

        if raw_line.starts_with(b"diff --git ") {
            tracker.in_hunk = false;
            tracker.allow_no_newline = false;
            sections.push(ParsedDiffSection {
                rename_from: None,
                rename_to: None,
                old_header_path: None,
                new_header_path: None,
                hunks: Vec::new(),
                is_truncated: false,
            });
            continue;
        }

        let Some(current) = sections.last_mut() else {
            continue;
        };

        if let Some(hunk_result) = parse_hunk_header(line_ref) {
            let (old_start, old_count, new_start, new_count) = hunk_result?;
            if total_lines >= max_lines && (old_count > 0 || new_count > 0) {
                current.is_truncated = true;
                break;
            }
            current.hunks.push(DiffHunk {
                header: line_ref.to_owned(),
                old_start,
                old_count,
                new_start,
                new_count,
                lines: Vec::new(),
            });
            tracker = HunkTracker {
                in_hunk: true,
                allow_no_newline: false,
                cur_old: old_start,
                cur_new: new_start,
                rem_old: old_count,
                rem_new: new_count,
            };
            tracker.finish_if_complete();
            continue;
        }

        if tracker.in_hunk {
            match parse_hunk_body_line(line_ref, current, &mut tracker, &mut total_lines, max_lines)
            {
                HunkLineOutcome::Appended => continue,
                HunkLineOutcome::LimitReached => {
                    current.is_truncated = true;
                    break;
                }
                HunkLineOutcome::NotHunkLine => {
                    tracker.in_hunk = false;
                }
            }
        }

        parse_section_header_metadata(raw_line, current);
    }

    Ok(sections)
}

fn parse_section_header_metadata(raw_line: &[u8], section: &mut ParsedDiffSection) {
    if let Some(from) = raw_line.strip_prefix(b"rename from ") {
        section.rename_from = Some(unquote_git_path(from));
    } else if let Some(to) = raw_line.strip_prefix(b"rename to ") {
        section.rename_to = Some(unquote_git_path(to));
    } else if let Some(old_path) = raw_line.strip_prefix(b"--- ") {
        section.old_header_path = parse_diff_header_path(old_path, b"a/");
    } else if let Some(new_path) = raw_line.strip_prefix(b"+++ ") {
        section.new_header_path = parse_diff_header_path(new_path, b"b/");
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum HunkLineOutcome {
    NotHunkLine,
    Appended,
    LimitReached,
}

fn try_append_no_newline(
    line: &str,
    section: &mut ParsedDiffSection,
    tracker: &mut HunkTracker,
    total_lines: &mut usize,
    max_lines: usize,
) -> HunkLineOutcome {
    if !tracker.allow_no_newline || line != "\\ No newline at end of file" {
        return HunkLineOutcome::NotHunkLine;
    }
    let Some(hunk) = section.hunks.last_mut() else {
        return HunkLineOutcome::NotHunkLine;
    };
    if *total_lines >= max_lines {
        return HunkLineOutcome::LimitReached;
    }
    hunk.lines.push(DiffLine {
        kind: DiffLineKind::NoNewline,
        old_line: None,
        new_line: None,
        text: line.to_owned(),
    });
    tracker.allow_no_newline = false;
    *total_lines += 1;
    HunkLineOutcome::Appended
}

fn parse_hunk_body_line(
    line: &str,
    section: &mut ParsedDiffSection,
    tracker: &mut HunkTracker,
    total_lines: &mut usize,
    max_lines: usize,
) -> HunkLineOutcome {
    let no_newline_outcome = try_append_no_newline(line, section, tracker, total_lines, max_lines);
    if no_newline_outcome != HunkLineOutcome::NotHunkLine {
        return no_newline_outcome;
    }

    let Some(hunk) = section.hunks.last_mut() else {
        return HunkLineOutcome::NotHunkLine;
    };

    // With `diff.suppressBlankEmpty=true`, Git omits the leading space on blank context lines.
    if line.is_empty() && tracker.rem_old > 0 && tracker.rem_new > 0 {
        if *total_lines >= max_lines {
            return HunkLineOutcome::LimitReached;
        }
        let old_line = tracker.cur_old;
        let new_line = tracker.cur_new;
        tracker.cur_old = tracker.cur_old.saturating_add(1);
        tracker.cur_new = tracker.cur_new.saturating_add(1);
        tracker.rem_old -= 1;
        tracker.rem_new -= 1;
        hunk.lines.push(DiffLine {
            kind: DiffLineKind::Context,
            old_line: Some(old_line),
            new_line: Some(new_line),
            text: String::new(),
        });
        tracker.allow_no_newline = true;
        *total_lines += 1;
        tracker.finish_if_complete();
        return HunkLineOutcome::Appended;
    }

    let Some((prefix, content)) = split_first_char(line) else {
        return HunkLineOutcome::NotHunkLine;
    };

    let diff_line = match prefix {
        ' ' if tracker.rem_old > 0 && tracker.rem_new > 0 => {
            if *total_lines >= max_lines {
                return HunkLineOutcome::LimitReached;
            }
            let old_line = tracker.cur_old;
            let new_line = tracker.cur_new;
            tracker.cur_old = tracker.cur_old.saturating_add(1);
            tracker.cur_new = tracker.cur_new.saturating_add(1);
            tracker.rem_old -= 1;
            tracker.rem_new -= 1;
            DiffLine {
                kind: DiffLineKind::Context,
                old_line: Some(old_line),
                new_line: Some(new_line),
                text: content.to_owned(),
            }
        }
        '+' if tracker.rem_new > 0 => {
            if *total_lines >= max_lines {
                return HunkLineOutcome::LimitReached;
            }
            let new_line = tracker.cur_new;
            tracker.cur_new = tracker.cur_new.saturating_add(1);
            tracker.rem_new -= 1;
            DiffLine {
                kind: DiffLineKind::Addition,
                old_line: None,
                new_line: Some(new_line),
                text: content.to_owned(),
            }
        }
        '-' if tracker.rem_old > 0 => {
            if *total_lines >= max_lines {
                return HunkLineOutcome::LimitReached;
            }
            let old_line = tracker.cur_old;
            tracker.cur_old = tracker.cur_old.saturating_add(1);
            tracker.rem_old -= 1;
            DiffLine {
                kind: DiffLineKind::Deletion,
                old_line: Some(old_line),
                new_line: None,
                text: content.to_owned(),
            }
        }
        _ => return HunkLineOutcome::NotHunkLine,
    };

    hunk.lines.push(diff_line);
    tracker.allow_no_newline = true;
    *total_lines += 1;
    tracker.finish_if_complete();
    HunkLineOutcome::Appended
}

fn split_first_char(text: &str) -> Option<(char, &str)> {
    let mut chars = text.chars();
    let first = chars.next()?;
    Some((first, chars.as_str()))
}

pub(crate) fn select_matching_stat(
    stats: Vec<RawFileStat>,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
) -> Option<RawFileStat> {
    if let Some(expected_old) = old_path_bytes
        && let Some(pos) = stats.iter().position(|stat| {
            stat.file.status == FileChangeStatus::Renamed
                && stat.file.path_bytes == path_bytes
                && stat.file.old_path_bytes.as_deref() == Some(expected_old)
        })
    {
        return stats.into_iter().nth(pos);
    }

    let pos = stats
        .iter()
        .position(|stat| stat.file.path_bytes == path_bytes)?;
    stats.into_iter().nth(pos)
}

fn section_matches_target(
    section: &ParsedDiffSection,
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

fn collect_matching_hunks(
    sections: Vec<ParsedDiffSection>,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
) -> (Vec<DiffHunk>, bool) {
    let mut hunks = Vec::new();
    let mut truncated = false;
    for section in sections {
        if section_matches_target(&section, path_bytes, old_path_bytes) {
            truncated |= section.is_truncated;
            hunks.extend(section.hunks);
        }
    }
    (hunks, truncated)
}

pub(crate) fn make_pathspec(prefix: &[u8], path_bytes: &[u8], suffix: &[u8]) -> OsString {
    let mut raw = Vec::with_capacity(prefix.len() + path_bytes.len() + suffix.len());
    raw.extend_from_slice(prefix);
    raw.extend_from_slice(path_bytes);
    raw.extend_from_slice(suffix);
    OsString::from_vec(raw)
}

pub(crate) fn should_exclude_descendants(candidate: &[u8], other_endpoint: Option<&[u8]>) -> bool {
    other_endpoint.is_none_or(|other| {
        !(other.starts_with(candidate) && other.get(candidate.len()) == Some(&b'/'))
    })
}

fn build_diff_tree_args(
    commit_hash: &str,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
    extra_flags: &[&str],
) -> Vec<OsString> {
    let mut args = Vec::with_capacity(14 + extra_flags.len());
    args.push(OsString::from("diff-tree"));
    args.push(OsString::from("--no-commit-id"));
    args.push(OsString::from("-r"));
    args.push(OsString::from("--root"));
    args.push(OsString::from("--diff-merges=first-parent"));
    args.push(OsString::from("--find-renames"));
    for &flag in extra_flags {
        args.push(OsString::from(flag));
    }
    args.push(OsString::from(commit_hash));
    args.push(OsString::from("--"));
    let rename_old = old_path_bytes.filter(|&old| old != path_bytes);
    if let Some(old) = rename_old {
        args.push(make_pathspec(b":(literal)", old, b""));
        if should_exclude_descendants(old, Some(path_bytes)) {
            args.push(make_pathspec(b":(exclude,literal)", old, b"/"));
        }
    }
    args.push(make_pathspec(b":(literal)", path_bytes, b""));
    if should_exclude_descendants(path_bytes, rename_old) {
        args.push(make_pathspec(b":(exclude,literal)", path_bytes, b"/"));
    }
    args
}

/// Reads the diff for one changed file in `commit_hash` (AC-013, AC-014, AC-085, AC-095).
/// Never retries a failed git command (AC-093).
pub(crate) fn read_commit_file_diff(
    runner: &ProcessRunner,
    repo_path: &Path,
    commit_hash: &str,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
) -> Result<FileDiff, CommandError> {
    read_commit_file_diff_with_limits(
        runner,
        repo_path,
        commit_hash,
        path_bytes,
        old_path_bytes,
        MAX_DIFF_BYTES,
        MAX_DIFF_LINES,
    )
}

pub(crate) fn read_commit_file_diff_with_limits(
    runner: &ProcessRunner,
    repo_path: &Path,
    commit_hash: &str,
    path_bytes: &[u8],
    old_path_bytes: Option<&[u8]>,
    max_bytes: usize,
    max_lines: usize,
) -> Result<FileDiff, CommandError> {
    if !is_valid_commit_oid(commit_hash) {
        return Err(CommandError::internal(format!(
            "Invalid commit hash `{commit_hash}`."
        )));
    }
    if path_bytes.is_empty() {
        return Err(CommandError::internal("File path must not be empty."));
    }

    let stat_args = build_diff_tree_args(
        commit_hash,
        path_bytes,
        old_path_bytes,
        &["--raw", "--numstat", "-z"],
    );
    let stat_output = runner.run_git(repo_path, GitRunMode::Read, stat_args)?;
    let stats = parse_raw_and_numstat_z(&stat_output.stdout)?;
    let matched = select_matching_stat(stats, path_bytes, old_path_bytes).ok_or_else(|| {
        CommandError::internal(format!(
            "File `{}` did not change in commit `{commit_hash}`.",
            String::from_utf8_lossy(path_bytes)
        ))
    })?;

    if matched.file.is_binary {
        return Ok(FileDiff {
            path: matched.file.path,
            old_path: matched.file.old_path,
            status: matched.file.status,
            is_binary: true,
            additions: None,
            deletions: None,
            old_mode: matched.old_mode,
            new_mode: matched.new_mode,
            is_truncated: false,
            hunks: Vec::new(),
        });
    }

    let patch_args = build_diff_tree_args(
        commit_hash,
        path_bytes,
        old_path_bytes,
        &[
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "-p",
        ],
    );
    let patch_output =
        runner.run_git_stdout_capped(repo_path, GitRunMode::Read, patch_args, max_bytes)?;
    let sections = parse_unified_diff_sections(&patch_output.stdout, max_lines)?;
    let (hunks, lines_truncated) = collect_matching_hunks(sections, path_bytes, old_path_bytes);

    Ok(FileDiff {
        path: matched.file.path,
        old_path: matched.file.old_path,
        status: matched.file.status,
        is_binary: false,
        additions: matched.file.additions,
        deletions: matched.file.deletions,
        old_mode: matched.old_mode,
        new_mode: matched.new_mode,
        is_truncated: patch_output.truncated || lines_truncated,
        hunks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::commit_detail::read_commit_detail;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::ffi::OsStr;
    use std::fmt::Write as _;
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn real_git_runner() -> ProcessRunner {
        let env = ShellEnv::detect();
        assert!(env.executable(ExecutableKind::Git).is_some());
        ProcessRunner::new(Arc::new(env))
    }

    fn run_git_commit(runner: &ProcessRunner, dir: &Path, message: &str) -> String {
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                [
                    "-c",
                    "user.name=Ada Lovelace",
                    "-c",
                    "user.email=ada@example.com",
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "-m",
                    message,
                ],
            )
            .expect("git commit");
        let rev = runner
            .run_git(dir, GitRunMode::Read, ["rev-parse", "HEAD"])
            .expect("rev-parse HEAD");
        String::from_utf8_lossy(&rev.stdout).trim().to_owned()
    }

    #[test]
    fn parses_multi_hunk_diff_with_implicit_counts_no_newline_and_literal_prefixes() {
        let patch = b"\
diff --git a/src/lib.rs b/src/lib.rs
index 1111111..2222222 100644
--- a/src/lib.rs
+++ b/src/lib.rs
@@ -1 +1,2 @@
-old
+new
+diff --git a/fake b/fake
@@ -10,2 +11,2 @@ fn helper()
 keep
-drop
\\ No newline at end of file
+@@ fake header inside body
\\ No newline at end of file
";
        let sections =
            parse_unified_diff_sections(patch, MAX_DIFF_LINES).expect("parse unified diff");
        assert_eq!(sections.len(), 1);
        let section = &sections[0];
        assert!(!section.is_truncated);
        assert_eq!(
            section.new_header_path.as_deref(),
            Some(b"src/lib.rs".as_slice())
        );
        assert_eq!(section.hunks.len(), 2);

        assert_eq!(
            section.hunks[0].lines,
            vec![
                DiffLine {
                    kind: DiffLineKind::Deletion,
                    old_line: Some(1),
                    new_line: None,
                    text: "old".to_owned(),
                },
                DiffLine {
                    kind: DiffLineKind::Addition,
                    old_line: None,
                    new_line: Some(1),
                    text: "new".to_owned(),
                },
                DiffLine {
                    kind: DiffLineKind::Addition,
                    old_line: None,
                    new_line: Some(2),
                    text: "diff --git a/fake b/fake".to_owned(),
                },
            ]
        );

        assert_eq!(
            section.hunks[1].lines,
            vec![
                DiffLine {
                    kind: DiffLineKind::Context,
                    old_line: Some(10),
                    new_line: Some(11),
                    text: "keep".to_owned(),
                },
                DiffLine {
                    kind: DiffLineKind::Deletion,
                    old_line: Some(11),
                    new_line: None,
                    text: "drop".to_owned(),
                },
                DiffLine {
                    kind: DiffLineKind::NoNewline,
                    old_line: None,
                    new_line: None,
                    text: "\\ No newline at end of file".to_owned(),
                },
                DiffLine {
                    kind: DiffLineKind::Addition,
                    old_line: None,
                    new_line: Some(12),
                    text: "@@ fake header inside body".to_owned(),
                },
                DiffLine {
                    kind: DiffLineKind::NoNewline,
                    old_line: None,
                    new_line: None,
                    text: "\\ No newline at end of file".to_owned(),
                },
            ]
        );
    }

    #[test]
    fn unquotes_git_c_escaped_paths_and_handles_suppress_blank_empty() {
        assert_eq!(
            unquote_git_path(b"\"a/dir/tab\\tname\\377.txt\""),
            b"a/dir/tab\tname\xff.txt"
        );
        assert_eq!(unquote_git_path(b"plain/path.rs"), b"plain/path.rs");

        // `diff.suppressBlankEmpty=true` omits leading space on empty context lines.
        let patch = b"\
diff --git a/blank.txt b/blank.txt
--- a/blank.txt
+++ b/blank.txt
@@ -1,2 +1,2 @@
-old

+new
";
        let sections =
            parse_unified_diff_sections(patch, MAX_DIFF_LINES).expect("parse blank context");
        assert_eq!(sections.len(), 1);
        assert_eq!(
            sections[0].hunks[0].lines,
            vec![
                DiffLine {
                    kind: DiffLineKind::Deletion,
                    old_line: Some(1),
                    new_line: None,
                    text: "old".to_owned(),
                },
                DiffLine {
                    kind: DiffLineKind::Context,
                    old_line: Some(2),
                    new_line: Some(1),
                    text: String::new(),
                },
                DiffLine {
                    kind: DiffLineKind::Addition,
                    old_line: None,
                    new_line: Some(2),
                    text: "new".to_owned(),
                },
            ]
        );
    }

    #[test]
    fn truncates_large_diff_cleanly_at_line_and_byte_limits() {
        let mut patch = String::from(
            "diff --git a/big.txt b/big.txt\n--- a/big.txt\n+++ b/big.txt\n@@ -0,0 +1,10 @@\n",
        );
        for i in 1..=10 {
            let _ = writeln!(patch, "+line {i}");
        }
        let sections =
            parse_unified_diff_sections(patch.as_bytes(), 4).expect("parse truncated diff");
        assert_eq!(sections.len(), 1);
        assert!(sections[0].is_truncated);
        assert_eq!(sections[0].hunks[0].lines.len(), 4);

        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).expect("create repo");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        let big_line = "x".repeat(4096);
        fs::write(repo.join("single-line.txt"), big_line).expect("write big line");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["add", "single-line.txt"])
            .expect("git add");
        let hash = run_git_commit(&runner, &repo, "big single line");

        let capped = read_commit_file_diff_with_limits(
            &runner,
            &repo,
            &hash,
            b"single-line.txt",
            None,
            512,
            MAX_DIFF_LINES,
        )
        .expect("read capped diff");
        assert!(capped.is_truncated);
        assert_eq!(capped.hunks.len(), 1);
        assert!(capped.hunks[0].lines[0].text.len() <= 512);
    }

    #[test]
    fn handles_typechange_rename_with_tab_and_descendant_and_non_utf8_paths() {
        use std::os::unix::ffi::OsStringExt;

        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).expect("create repo");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");

        fs::write(repo.join("item"), "old content\n").expect("write item");
        fs::write(repo.join("a"), "line 1\nline 2\nline 3\n").expect("write a");
        fs::write(repo.join("seed-blob"), "non-utf8 body\n").expect("write seed blob");
        let blob_oid_out = runner
            .run_git(&repo, GitRunMode::Read, ["hash-object", "-w", "seed-blob"])
            .expect("hash-object");
        let blob_oid = String::from_utf8_lossy(&blob_oid_out.stdout)
            .trim()
            .to_owned();
        fs::remove_file(repo.join("seed-blob")).expect("remove seed blob");

        runner
            .run_git(&repo, GitRunMode::Mutation, ["add", "item", "a"])
            .expect("git add");
        // Insert a non-UTF-8 path directly into Git's index so the test works on APFS too.
        let cache_info = format!("100644,{blob_oid},");
        let mut raw_cache_info = cache_info.into_bytes();
        raw_cache_info.extend_from_slice(b"non\xffutf8.txt");
        runner
            .run_git(
                &repo,
                GitRunMode::Mutation,
                [
                    OsStr::new("update-index"),
                    OsStr::new("--add"),
                    OsStr::new("--cacheinfo"),
                    OsStr::new(&std::ffi::OsString::from_vec(raw_cache_info)),
                ],
            )
            .expect("update-index non-utf8");
        let base_hash = run_git_commit(&runner, &repo, "base");

        // Replace regular file `item` with a symlink, rename `a` -> `a\tquoted`, and add `a/extra`.
        fs::remove_file(repo.join("item")).expect("remove item");
        symlink("target-link", repo.join("item")).expect("create symlink");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["mv", "a", "a\tquoted"])
            .expect("mv a");
        fs::create_dir_all(repo.join("a")).expect("mkdir a");
        fs::write(repo.join("a/extra"), "descendant\n").expect("write a/extra");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["add", "item", "a/extra"])
            .expect("git add changes");
        let change_hash = run_git_commit(&runner, &repo, "typechange and special paths");

        // Typechange collects both halves (deletion + symlink addition).
        let typechange_diff = read_commit_file_diff(&runner, &repo, &change_hash, b"item", None)
            .expect("read typechange diff");
        assert_eq!(typechange_diff.hunks.len(), 2);
        assert_eq!(
            typechange_diff.hunks[0].lines[0].kind,
            DiffLineKind::Deletion
        );
        assert_eq!(
            typechange_diff.hunks[1].lines[0].kind,
            DiffLineKind::Addition
        );

        // Renaming `a` -> `a\tquoted` while `a/extra` also matches pathspec `a`
        // must never substitute `a/extra`'s patch.
        let rename_diff =
            read_commit_file_diff(&runner, &repo, &change_hash, b"a\tquoted", Some(b"a"))
                .expect("read tab rename diff");
        assert_eq!(rename_diff.status, FileChangeStatus::Renamed);
        assert_eq!(rename_diff.hunks, Vec::<DiffHunk>::new());

        // Non-UTF-8 path preserved end-to-end via raw bytes.
        let detail = read_commit_detail(&runner, &repo, &base_hash).expect("read detail");
        let bad_entry = detail
            .files
            .iter()
            .find(|file| file.path_bytes == b"non\xffutf8.txt")
            .expect("find non-utf8 entry");
        let non_utf8_diff = read_commit_file_diff(
            &runner,
            &repo,
            &base_hash,
            &bad_entry.path_bytes,
            bad_entry.old_path_bytes.as_deref(),
        )
        .expect("read non-utf8 diff");
        assert_eq!(non_utf8_diff.hunks[0].lines[0].text, "non-utf8 body");
    }

    #[test]
    fn reads_space_filename_and_excludes_large_descendant_from_budget() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).expect("create repo");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");

        fs::write(repo.join("release notes.md"), "line 1\n").expect("write space file");
        let mut seed_a = String::new();
        for i in 1..=10 {
            let _ = writeln!(seed_a, "row {i}");
        }
        fs::write(repo.join("a"), seed_a).expect("write a");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["add", "."])
            .expect("git add");
        run_git_commit(&runner, &repo, "init");

        fs::write(repo.join("release notes.md"), "line 1\nline 2\n").expect("edit space file");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["mv", "a", "z"])
            .expect("mv a -> z");
        let mut edited_z = String::new();
        for i in 1..=10 {
            let _ = writeln!(edited_z, "row {i}");
        }
        edited_z.push_str("row 11\n");
        fs::write(repo.join("z"), edited_z).expect("edit z");
        fs::create_dir_all(repo.join("a")).expect("mkdir a");
        fs::write(repo.join("a/extra"), "y".repeat(4096)).expect("write huge a/extra");
        runner
            .run_git(
                &repo,
                GitRunMode::Mutation,
                ["add", "release notes.md", "z", "a/extra"],
            )
            .expect("git add changes");
        let hash = run_git_commit(&runner, &repo, "space and descendant");

        // Filename with spaces must strip Git's trailing `\t` header delimiter and return hunks.
        let space_diff = read_commit_file_diff(&runner, &repo, &hash, b"release notes.md", None)
            .expect("read space filename diff");
        assert_eq!(space_diff.hunks.len(), 1);
        assert_eq!(space_diff.hunks[0].lines[1].text, "line 2");

        // Large `a/extra` (> 4 KiB) must be excluded so `a -> z` rename diff fits in 512 bytes.
        let rename_diff = read_commit_file_diff_with_limits(
            &runner,
            &repo,
            &hash,
            b"z",
            Some(b"a"),
            512,
            MAX_DIFF_LINES,
        )
        .expect("read rename diff without descendant exhaustion");
        assert!(!rename_diff.is_truncated);
        assert_eq!(rename_diff.status, FileChangeStatus::Renamed);
        assert_eq!(rename_diff.hunks.len(), 1);
    }

    fn setup_diff_test_repo(runner: &ProcessRunner, repo: &Path) -> (String, String) {
        runner
            .run_git(repo, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");

        fs::write(repo.join("notes.txt"), "alpha\nbeta\n").expect("write notes");
        fs::write(repo.join("pure.txt"), "same 1\nsame 2\nsame 3\n").expect("write pure");
        runner
            .run_git(repo, GitRunMode::Mutation, ["add", "."])
            .expect("git add root");
        let root_hash = run_git_commit(runner, repo, "root");

        runner
            .run_git(repo, GitRunMode::Mutation, ["switch", "-c", "feature"])
            .expect("switch feature");
        fs::write(repo.join("notes.txt"), "alpha\ngamma\n").expect("modify notes");
        fs::write(repo.join("asset.png"), b"\x89PNG\r\n\x1a\n\x00\x00\x00").expect("write binary");
        runner
            .run_git(
                repo,
                GitRunMode::Mutation,
                ["add", "notes.txt", "asset.png"],
            )
            .expect("git add");
        runner
            .run_git(repo, GitRunMode::Mutation, ["mv", "pure.txt", "moved.txt"])
            .expect("git mv");
        let feature_hash = run_git_commit(runner, repo, "feature changes");
        (root_hash, feature_hash)
    }

    #[test]
    fn reads_root_text_pure_rename_and_binary_file_diffs_from_real_git() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).expect("create repo");
        let (root_hash, feature_hash) = setup_diff_test_repo(&runner, &repo);

        // Root commit diff (AC-095): every line is Addition with new_line starting at 1.
        let root_diff = read_commit_file_diff(&runner, &repo, &root_hash, b"notes.txt", None)
            .expect("root diff");
        assert_eq!(root_diff.status, FileChangeStatus::Added);
        assert!(!root_diff.is_binary);
        assert_eq!(root_diff.additions, Some(2));
        assert_eq!(root_diff.deletions, Some(0));
        assert_eq!(root_diff.old_mode, None);
        assert_eq!(root_diff.new_mode.as_deref(), Some("100644"));
        assert_eq!(
            root_diff.hunks[0].lines,
            vec![
                DiffLine {
                    kind: DiffLineKind::Addition,
                    old_line: None,
                    new_line: Some(1),
                    text: "alpha".to_owned(),
                },
                DiffLine {
                    kind: DiffLineKind::Addition,
                    old_line: None,
                    new_line: Some(2),
                    text: "beta".to_owned(),
                },
            ]
        );

        // Text diff (AC-013).
        let text_diff = read_commit_file_diff(&runner, &repo, &feature_hash, b"notes.txt", None)
            .expect("text diff");
        assert_eq!(text_diff.status, FileChangeStatus::Modified);
        assert_eq!(text_diff.additions, Some(1));
        assert_eq!(text_diff.deletions, Some(1));
        assert_eq!(text_diff.hunks.len(), 1);
        assert!(text_diff.hunks[0].lines.iter().any(|line| {
            line.kind == DiffLineKind::Deletion && line.old_line == Some(2) && line.text == "beta"
        }));
        assert!(text_diff.hunks[0].lines.iter().any(|line| {
            line.kind == DiffLineKind::Addition && line.new_line == Some(2) && line.text == "gamma"
        }));

        // Pure rename (100% similarity, 0 hunks).
        let rename_diff = read_commit_file_diff(
            &runner,
            &repo,
            &feature_hash,
            b"moved.txt",
            Some(b"pure.txt"),
        )
        .expect("pure rename diff");
        assert_eq!(rename_diff.status, FileChangeStatus::Renamed);
        assert_eq!(rename_diff.old_path.as_deref(), Some("pure.txt"));
        assert!(!rename_diff.is_binary);
        assert_eq!(rename_diff.hunks, Vec::<DiffHunk>::new());

        // Binary diff (AC-014): machine-detected binary, no hunks.
        let binary_diff = read_commit_file_diff(&runner, &repo, &feature_hash, b"asset.png", None)
            .expect("binary diff");
        assert!(binary_diff.is_binary);
        assert_eq!(binary_diff.additions, None);
        assert_eq!(binary_diff.deletions, None);
        assert_eq!(binary_diff.hunks, Vec::<DiffHunk>::new());
    }

    #[test]
    fn reads_merge_commit_file_diff_against_first_parent() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).expect("create repo");
        let _hashes = setup_diff_test_repo(&runner, &repo);

        runner
            .run_git(&repo, GitRunMode::Mutation, ["switch", "main"])
            .expect("switch main");
        fs::write(repo.join("main.txt"), "main\n").expect("write main.txt");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["add", "main.txt"])
            .expect("git add main.txt");
        run_git_commit(&runner, &repo, "advance main");
        runner
            .run_git(
                &repo,
                GitRunMode::Mutation,
                [
                    "-c",
                    "user.name=Ada Lovelace",
                    "-c",
                    "user.email=ada@example.com",
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "commit.gpgsign=false",
                    "merge",
                    "--no-ff",
                    "-m",
                    "merge feature",
                    "feature",
                ],
            )
            .expect("git merge");
        let merge_rev = runner
            .run_git(&repo, GitRunMode::Read, ["rev-parse", "HEAD"])
            .expect("rev-parse merge");
        let merge_hash = String::from_utf8_lossy(&merge_rev.stdout).trim().to_owned();

        let merge_notes_diff =
            read_commit_file_diff(&runner, &repo, &merge_hash, b"notes.txt", None)
                .expect("merge first-parent diff");
        assert_eq!(merge_notes_diff.status, FileChangeStatus::Modified);
        assert_eq!(merge_notes_diff.hunks.len(), 1);
    }

    #[test]
    fn marks_diff_truncated_only_when_an_eligible_row_is_omitted() {
        let exact_patch = b"diff --git a/a.txt b/a.txt\nindex 111..222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n keep\n-old\n+new\n";
        let exact = parse_unified_diff_sections(exact_patch, 3).expect("exact limit");
        assert_eq!(exact.len(), 1);
        assert!(!exact[0].is_truncated);
        assert_eq!(exact[0].hunks[0].lines.len(), 3);

        let no_newline_over = b"diff --git a/a.txt b/a.txt\nindex 111..222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n keep\n-old\n+new\n\\ No newline at end of file\n";
        let truncated_no_newline =
            parse_unified_diff_sections(no_newline_over, 3).expect("no-newline over limit");
        assert!(truncated_no_newline[0].is_truncated);
        assert_eq!(truncated_no_newline[0].hunks[0].lines.len(), 3);

        let body_over = b"diff --git a/a.txt b/a.txt\nindex 111..222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,4 +1,4 @@\n keep\n-old\n+new\n tail\n";
        let truncated_body = parse_unified_diff_sections(body_over, 3).expect("body over limit");
        assert!(truncated_body[0].is_truncated);
        assert_eq!(truncated_body[0].hunks[0].lines.len(), 3);
    }

    #[test]
    fn reads_file_to_directory_and_directory_to_file_rename_diffs() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).expect("create repo");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");

        fs::write(repo.join("a"), "payload line 1\npayload line 2\n").expect("write a");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["add", "a"])
            .expect("git add a");
        run_git_commit(&runner, &repo, "initial a file");

        fs::remove_file(repo.join("a")).expect("remove file a");
        fs::create_dir_all(repo.join("a")).expect("mkdir a");
        fs::write(repo.join("a/b"), "payload line 1\npayload line 2\n").expect("write a/b");
        fs::write(repo.join("a/other"), "unrelated sibling\n").expect("write a/other");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["add", "-A"])
            .expect("git add a/b");
        let c_forward = run_git_commit(&runner, &repo, "rename a to a/b");

        let forward_diff = read_commit_file_diff(&runner, &repo, &c_forward, b"a/b", Some(b"a"))
            .expect("a -> a/b diff");
        assert_eq!(forward_diff.status, FileChangeStatus::Renamed);
        assert_eq!(forward_diff.old_path.as_deref(), Some("a"));
        assert_eq!(forward_diff.path, "a/b");

        fs::remove_dir_all(repo.join("a")).expect("rm dir a");
        fs::write(repo.join("a"), "payload line 1\npayload line 2\n").expect("write a again");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["add", "-A"])
            .expect("git add a");
        let c_reverse = run_git_commit(&runner, &repo, "rename a/b to a");

        let reverse_diff = read_commit_file_diff(&runner, &repo, &c_reverse, b"a", Some(b"a/b"))
            .expect("a/b -> a diff");
        assert_eq!(reverse_diff.status, FileChangeStatus::Renamed);
        assert_eq!(reverse_diff.old_path.as_deref(), Some("a/b"));
        assert_eq!(reverse_diff.path, "a");
    }
}
