use std::collections::BTreeSet;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::runner::{GitRunMode, ProcessRunner};

/// Default number of commits returned per history page (Spec D12).
pub const DEFAULT_HISTORY_PAGE_SIZE: u32 = 5_000;

pub(crate) const GIT_LOG_FORMAT: &str = "--format=tformat:%H%x00%P%x00%an%x00%ae%x00%at%x00%s";
const FIELDS_PER_COMMIT: usize = 6;

/// One commit row returned in `git log --topo-order` order for graph layout.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GraphCommit {
    pub hash: String,
    pub parents: Vec<String>,
    pub author_name: String,
    pub author_email: String,
    #[ts(type = "number")]
    pub author_timestamp: i64,
    pub subject: String,
}

/// One page of repository history in topological order.
///
/// Pagination offsets (`offset`, `next_offset`) are evaluated against the live
/// ref, worktree, and stash tip set; callers must reload from `offset = 0` when
/// `repository-changed` fires (AC-015).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    pub commits: Vec<GraphCommit>,
    pub offset: u32,
    pub page_size: u32,
    pub has_more: bool,
    pub next_offset: Option<u32>,
}

pub(crate) fn is_valid_commit_oid(value: &str) -> bool {
    value.len() >= 40
        && value.bytes().all(|byte| byte.is_ascii_hexdigit())
        && value.bytes().any(|byte| byte != b'0')
}

pub(crate) fn parse_git_log_z(bytes: &[u8]) -> Result<Vec<GraphCommit>, CommandError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }

    let trimmed = bytes.strip_suffix(b"\0").unwrap_or(bytes);
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let fields: Vec<&[u8]> = trimmed.split(|&byte| byte == b'\0').collect();
    if !fields.len().is_multiple_of(FIELDS_PER_COMMIT) {
        return Err(CommandError::internal(format!(
            "Unexpected git log field count: {} (expected multiple of {FIELDS_PER_COMMIT}).",
            fields.len()
        )));
    }

    let mut commits = Vec::with_capacity(fields.len() / FIELDS_PER_COMMIT);
    for chunk in fields.as_chunks::<FIELDS_PER_COMMIT>().0 {
        let hash = String::from_utf8_lossy(chunk[0]).trim().to_owned();
        if hash.is_empty() {
            return Err(CommandError::internal(
                "Encountered git log commit record with empty hash.",
            ));
        }

        let parents_str = String::from_utf8_lossy(chunk[1]);
        let parents = parents_str
            .split(' ')
            .filter(|parent| !parent.is_empty())
            .map(str::to_owned)
            .collect();

        let author_name = String::from_utf8_lossy(chunk[2]).into_owned();
        let author_email = String::from_utf8_lossy(chunk[3]).into_owned();

        let timestamp_raw = String::from_utf8_lossy(chunk[4]);
        let author_timestamp = timestamp_raw.trim().parse::<i64>().map_err(|error| {
            CommandError::internal(format!(
                "Invalid commit timestamp `{}` for `{hash}`: {error}",
                timestamp_raw.trim()
            ))
        })?;

        let subject = String::from_utf8_lossy(chunk[5]).into_owned();

        commits.push(GraphCommit {
            hash,
            parents,
            author_name,
            author_email,
            author_timestamp,
            subject,
        });
    }

    Ok(commits)
}

pub(crate) fn parse_stash_base_commits(bytes: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(bytes);
    let mut bases = BTreeSet::new();
    for line in text.lines() {
        if let Some(first_parent) = line.split_ascii_whitespace().next()
            && is_valid_commit_oid(first_parent)
        {
            bases.insert(first_parent.to_owned());
        }
    }
    bases.into_iter().collect()
}

pub(crate) fn read_stash_base_commits(
    runner: &ProcessRunner,
    repo_path: &Path,
    has_stash_ref: bool,
) -> Result<Vec<String>, CommandError> {
    if !has_stash_ref {
        return Ok(Vec::new());
    }

    let Some(reflog_stdout) = run_stash_log_allowing_missing(
        runner,
        repo_path,
        [
            "log",
            "-g",
            "--no-show-signature",
            "--encoding=UTF-8",
            "--format=%P",
            "refs/stash",
            "--",
        ],
    )?
    else {
        return Ok(Vec::new());
    };
    let bases = parse_stash_base_commits(&reflog_stdout);
    if !bases.is_empty() {
        return Ok(bases);
    }

    // Fallback when `refs/stash` exists without an accompanying reflog file.
    let Some(tip_stdout) = run_stash_log_allowing_missing(
        runner,
        repo_path,
        [
            "log",
            "-n",
            "1",
            "--no-show-signature",
            "--encoding=UTF-8",
            "--format=%P",
            "refs/stash",
            "--",
        ],
    )?
    else {
        return Ok(Vec::new());
    };
    Ok(parse_stash_base_commits(&tip_stdout))
}

pub(crate) fn run_stash_log_allowing_missing<const N: usize>(
    runner: &ProcessRunner,
    repo_path: &Path,
    args: [&str; N],
) -> Result<Option<Vec<u8>>, CommandError> {
    match runner.run_git(repo_path, GitRunMode::Read, args) {
        Ok(output) => Ok(Some(output.stdout)),
        Err(err) => {
            if matches!(
                crate::git::refs::has_stash_ref(runner, repo_path),
                Ok(false)
            ) {
                Ok(None)
            } else {
                Err(err)
            }
        }
    }
}

pub(crate) fn read_history_page(
    runner: &ProcessRunner,
    repo_path: &Path,
    extra_tips: &[String],
    offset: u32,
    page_size: u32,
) -> Result<HistoryPage, CommandError> {
    if page_size == 0 || page_size > DEFAULT_HISTORY_PAGE_SIZE {
        return Err(CommandError::internal(format!(
            "History page size must be between 1 and {DEFAULT_HISTORY_PAGE_SIZE}."
        )));
    }
    if i32::try_from(offset).is_err() {
        return Err(CommandError::internal(format!(
            "History offset must be between 0 and {}.",
            i32::MAX
        )));
    }

    let fetch_count = u64::from(page_size) + 1;
    let skip_arg = format!("--skip={offset}");
    let max_count_arg = format!("--max-count={fetch_count}");

    let mut unique_tips = BTreeSet::new();
    for tip in extra_tips {
        if is_valid_commit_oid(tip) {
            unique_tips.insert(tip.as_str());
        }
    }

    let mut args = Vec::with_capacity(12 + unique_tips.len());
    args.push("log");
    args.push("-z");
    args.push("--topo-order");
    args.push("--no-show-signature");
    args.push("--encoding=UTF-8");
    args.push("--ignore-missing");
    args.push(&skip_arg);
    args.push(&max_count_arg);
    args.push(GIT_LOG_FORMAT);
    args.push("--branches");
    args.push("--remotes");
    args.push("--tags");
    args.extend(unique_tips);
    args.push("--");

    let output = runner.run_git(repo_path, GitRunMode::Read, args)?;
    let mut commits = parse_git_log_z(&output.stdout)?;

    let page_size_usize = usize::try_from(page_size).map_err(|error| {
        CommandError::internal(format!("Page size exceeds platform limits: {error}"))
    })?;
    let has_more = commits.len() > page_size_usize;
    if has_more {
        commits.truncate(page_size_usize);
    }

    let next_offset = if has_more {
        Some(
            offset
                .checked_add(page_size)
                .ok_or_else(|| CommandError::internal("History pagination offset overflow."))?,
        )
    } else {
        None
    };

    Ok(HistoryPage {
        commits,
        offset,
        page_size,
        has_more,
        next_offset,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_empty_git_log_output() {
        assert_eq!(parse_git_log_z(b"").expect("empty log"), Vec::new());
        assert_eq!(parse_git_log_z(b"\0").expect("nul-only log"), Vec::new());
    }

    #[test]
    fn parses_recorded_git_log_z_with_merge_root_and_special_characters() {
        let mut raw = Vec::new();
        raw.extend_from_slice(
            b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\0\
bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb cccccccccccccccccccccccccccccccccccccccc\0\
Ada Lovelace\0ada@example.com\x001733600000\0merge 'feat' \"quoted\" \x1f line\0",
        );
        raw.extend_from_slice(
            b"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\0\0\
Grace Hopper\0grace@example.com\x001733500000\0root commit\0",
        );

        let commits = parse_git_log_z(&raw).expect("parse recorded git log");
        assert_eq!(
            commits,
            vec![
                GraphCommit {
                    hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
                    parents: vec![
                        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_owned(),
                        "cccccccccccccccccccccccccccccccccccccccc".to_owned(),
                    ],
                    author_name: "Ada Lovelace".to_owned(),
                    author_email: "ada@example.com".to_owned(),
                    author_timestamp: 1_733_600_000,
                    subject: "merge 'feat' \"quoted\" \x1f line".to_owned(),
                },
                GraphCommit {
                    hash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_owned(),
                    parents: Vec::new(),
                    author_name: "Grace Hopper".to_owned(),
                    author_email: "grace@example.com".to_owned(),
                    author_timestamp: 1_733_500_000,
                    subject: "root commit".to_owned(),
                },
            ]
        );
    }

    #[test]
    fn parses_git_log_z_with_non_utf8_bytes_lossily() {
        let raw = b"1111111111111111111111111111111111111111\0\0\
Ren\xe9\0rene@example.com\x001700000000\0subject \xff byte\0";
        let commits = parse_git_log_z(raw).expect("lossy utf8 parse");
        assert_eq!(commits.len(), 1);
        assert!(commits[0].author_name.contains('\u{FFFD}'));
        assert!(commits[0].subject.contains('\u{FFFD}'));
    }

    #[test]
    fn rejects_malformed_git_log_records() {
        let incomplete = b"1111111111111111111111111111111111111111\0\0Author\0";
        assert!(parse_git_log_z(incomplete).is_err());

        let bad_timestamp =
            b"1111111111111111111111111111111111111111\0\0Author\0a@b.c\0not-a-number\0subj\0";
        assert!(parse_git_log_z(bad_timestamp).is_err());
    }

    #[test]
    fn parses_stash_base_commits_deduplicated_and_ordered() {
        let raw = b"\
bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb cccccccccccccccccccccccccccccccccccccccc\n\
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa dddddddddddddddddddddddddddddddddddddddd eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\n\
bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb ffffffffffffffffffffffffffffffffffffffff\n\
0000000000000000000000000000000000000000\n\
\n";
        let bases = parse_stash_base_commits(raw);
        assert_eq!(
            bases,
            vec![
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
                "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_owned(),
            ]
        );
    }

    #[test]
    fn rejects_out_of_range_offset_before_spawning_git() {
        use crate::shell_env::{PathSource, ResolvedExecutables, ShellEnv};
        use std::ffi::OsString;
        use std::sync::Arc;

        let runner = ProcessRunner::new(Arc::new(ShellEnv::with_executables(
            OsString::new(),
            PathSource::LoginShell,
            ResolvedExecutables::default(),
        )));
        let err = read_history_page(&runner, Path::new("."), &[], (i32::MAX as u32) + 1, 10)
            .expect_err("offset > i32::MAX must fail before spawning git");
        assert!(err.message.contains("History offset"));
    }

    #[test]
    fn handles_concurrent_stash_drop_while_preserving_other_stash_errors() {
        use crate::shell_env::{PathSource, ResolvedExecutables, ShellEnv};
        use std::fs::{self, File};
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;
        use std::sync::Arc;
        use tempfile::TempDir;

        let temp = TempDir::new().expect("temp dir");
        let missing_stash_git = temp.path().join("git-missing");
        let mut f1 = File::create(&missing_stash_git).expect("create script");
        f1.write_all(
            b"#!/bin/sh
if [ \"$1\" = \"log\" ]; then
  printf \"fatal: bad revision 'refs/stash'\\n\" >&2
  exit 128
fi
exit 0
",
        )
        .expect("write script");
        let mut p1 = fs::metadata(&missing_stash_git)
            .expect("stat")
            .permissions();
        p1.set_mode(0o755);
        fs::set_permissions(&missing_stash_git, p1).expect("chmod");

        let runner_missing = ProcessRunner::new(Arc::new(ShellEnv::with_executables(
            temp.path().as_os_str().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(missing_stash_git),
                gh: None,
                paradev: None,
            },
        )));
        let bases =
            read_stash_base_commits(&runner_missing, temp.path(), true).expect("dropped stash");
        assert_eq!(bases, Vec::<String>::new());

        let failing_stash_git = temp.path().join("git-present");
        let mut f2 = File::create(&failing_stash_git).expect("create script");
        f2.write_all(
            b"#!/bin/sh
if [ \"$1\" = \"log\" ]; then
  printf 'fatal: corrupted stash object\\n' >&2
  exit 128
fi
printf 'refs/stash\\n'
exit 0
",
        )
        .expect("write script");
        let mut p2 = fs::metadata(&failing_stash_git)
            .expect("stat")
            .permissions();
        p2.set_mode(0o755);
        fs::set_permissions(&failing_stash_git, p2).expect("chmod");

        let runner_present = ProcessRunner::new(Arc::new(ShellEnv::with_executables(
            temp.path().as_os_str().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(failing_stash_git),
                gh: None,
                paradev: None,
            },
        )));
        let err = read_stash_base_commits(&runner_present, temp.path(), true)
            .expect_err("error when refs/stash still exists must propagate");
        assert!(err.output.contains("corrupted stash object"));
    }
}
