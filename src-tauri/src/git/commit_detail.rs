use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::history::is_valid_commit_oid;
use crate::git::runner::{GitRunMode, ProcessRunner};

const COMMIT_DETAIL_FORMAT: &str = "--format=tformat:%H%x00%P%x00%an%x00%ae%x00%at%x00%B";
const METADATA_FIELD_COUNT: usize = 6;

/// Change type of a file in a commit (AC-012).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FileChangeStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
}

/// One changed file listed in a commit detail (AC-012, AC-014, AC-085, AC-095).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub path: String,
    pub old_path: Option<String>,
    pub path_bytes: Vec<u8>,
    pub old_path_bytes: Option<Vec<u8>>,
    pub status: FileChangeStatus,
    pub is_binary: bool,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
}

/// Full metadata and changed files for a single commit (AC-012, AC-085, AC-095).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    pub hash: String,
    pub parents: Vec<String>,
    pub author_name: String,
    pub author_email: String,
    #[ts(type = "number")]
    pub author_timestamp: i64,
    pub message: String,
    pub files: Vec<ChangedFile>,
}

/// Internal representation carrying file modes alongside `ChangedFile` for reuse
/// by the diff loader.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawFileStat {
    pub(crate) file: ChangedFile,
    pub(crate) old_mode: Option<String>,
    pub(crate) new_mode: Option<String>,
}

struct ParsedRawEntry<'a> {
    status: FileChangeStatus,
    old_path_bytes: Option<&'a [u8]>,
    new_path_bytes: &'a [u8],
    old_mode: Option<String>,
    new_mode: Option<String>,
}

struct ParsedNumstatEntry<'a> {
    is_binary: bool,
    additions: Option<u32>,
    deletions: Option<u32>,
    old_path_bytes: Option<&'a [u8]>,
    new_path_bytes: &'a [u8],
}

fn next_nul_token<'a>(cursor: &mut &'a [u8]) -> Option<&'a [u8]> {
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

fn trim_leading_newlines(mut bytes: &[u8]) -> &[u8] {
    while let Some((&first, rest)) = bytes.split_first() {
        if first == b'\n' || first == b'\r' {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

fn normalize_mode(mode_bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(mode_bytes);
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed == "000000" {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn parse_raw_header<'a>(
    header: &[u8],
    cursor: &mut &'a [u8],
) -> Result<ParsedRawEntry<'a>, CommandError> {
    let body = header.strip_prefix(b":").ok_or_else(|| {
        CommandError::internal("Expected `:` prefix on git --raw diff-tree record.")
    })?;
    let mut parts = body.split(|&byte| byte == b' ');
    let old_mode_bytes = parts
        .next()
        .ok_or_else(|| CommandError::internal("Missing old mode in git --raw record."))?;
    let new_mode_bytes = parts
        .next()
        .ok_or_else(|| CommandError::internal("Missing new mode in git --raw record."))?;
    let _old_oid = parts
        .next()
        .ok_or_else(|| CommandError::internal("Missing old oid in git --raw record."))?;
    let _new_oid = parts
        .next()
        .ok_or_else(|| CommandError::internal("Missing new oid in git --raw record."))?;
    let status_bytes = parts
        .next()
        .ok_or_else(|| CommandError::internal("Missing status in git --raw record."))?;
    let status_code = status_bytes
        .first()
        .copied()
        .ok_or_else(|| CommandError::internal("Empty status code in git --raw record."))?;

    let (status, old_path_bytes, new_path_bytes) = match status_code {
        b'R' => {
            let old_path = next_nul_token(cursor).ok_or_else(|| {
                CommandError::internal("Missing old path for renamed entry in git --raw -z.")
            })?;
            let new_path = next_nul_token(cursor).ok_or_else(|| {
                CommandError::internal("Missing new path for renamed entry in git --raw -z.")
            })?;
            (FileChangeStatus::Renamed, Some(old_path), new_path)
        }
        b'C' => {
            let _source_path = next_nul_token(cursor).ok_or_else(|| {
                CommandError::internal("Missing source path for copied entry in git --raw -z.")
            })?;
            let new_path = next_nul_token(cursor).ok_or_else(|| {
                CommandError::internal("Missing target path for copied entry in git --raw -z.")
            })?;
            (FileChangeStatus::Added, None, new_path)
        }
        b'A' => {
            let path = next_nul_token(cursor).ok_or_else(|| {
                CommandError::internal("Missing path for added entry in git --raw -z.")
            })?;
            (FileChangeStatus::Added, None, path)
        }
        b'D' => {
            let path = next_nul_token(cursor).ok_or_else(|| {
                CommandError::internal("Missing path for deleted entry in git --raw -z.")
            })?;
            (FileChangeStatus::Deleted, None, path)
        }
        _ => {
            let path = next_nul_token(cursor).ok_or_else(|| {
                CommandError::internal("Missing path for modified entry in git --raw -z.")
            })?;
            (FileChangeStatus::Modified, None, path)
        }
    };

    Ok(ParsedRawEntry {
        status,
        old_path_bytes,
        new_path_bytes,
        old_mode: normalize_mode(old_mode_bytes),
        new_mode: normalize_mode(new_mode_bytes),
    })
}

fn parse_numstat_count(token: &[u8]) -> Result<u32, CommandError> {
    let text = String::from_utf8_lossy(token);
    text.trim().parse::<u32>().map_err(|error| {
        CommandError::internal(format!(
            "Invalid git numstat count `{}`: {error}",
            text.trim()
        ))
    })
}

fn parse_numstat_entry<'a>(
    first_token: &'a [u8],
    cursor: &mut &'a [u8],
) -> Result<ParsedNumstatEntry<'a>, CommandError> {
    let mut fields = first_token.splitn(3, |&byte| byte == b'\t');
    let add_token = fields
        .next()
        .ok_or_else(|| CommandError::internal("Missing additions column in git --numstat -z."))?;
    let del_token = fields
        .next()
        .ok_or_else(|| CommandError::internal("Missing deletions column in git --numstat -z."))?;
    let path_field = fields
        .next()
        .ok_or_else(|| CommandError::internal("Missing path column in git --numstat -z."))?;

    let (is_binary, additions, deletions) = if add_token == b"-" && del_token == b"-" {
        (true, None, None)
    } else {
        (
            false,
            Some(parse_numstat_count(add_token)?),
            Some(parse_numstat_count(del_token)?),
        )
    };

    let (old_path_bytes, new_path_bytes) = if path_field.is_empty() {
        let old_path = next_nul_token(cursor).ok_or_else(|| {
            CommandError::internal("Missing old path in renamed git --numstat -z record.")
        })?;
        let new_path = next_nul_token(cursor).ok_or_else(|| {
            CommandError::internal("Missing new path in renamed git --numstat -z record.")
        })?;
        (Some(old_path), new_path)
    } else {
        (None, path_field)
    };

    Ok(ParsedNumstatEntry {
        is_binary,
        additions,
        deletions,
        old_path_bytes,
        new_path_bytes,
    })
}

fn find_matching_numstat_index(
    raw: &ParsedRawEntry<'_>,
    numstats: &[ParsedNumstatEntry<'_>],
    used: &[bool],
) -> Option<usize> {
    if let Some(old_raw) = raw.old_path_bytes
        && let Some(idx) = numstats.iter().enumerate().position(|(idx, entry)| {
            !used[idx]
                && entry.old_path_bytes == Some(old_raw)
                && entry.new_path_bytes == raw.new_path_bytes
        })
    {
        return Some(idx);
    }

    numstats
        .iter()
        .enumerate()
        .position(|(idx, entry)| !used[idx] && entry.new_path_bytes == raw.new_path_bytes)
}

/// Parses concatenated `--raw --numstat -z` output emitted by `git show` or
/// `git diff-tree`.
pub(crate) fn parse_raw_and_numstat_z(bytes: &[u8]) -> Result<Vec<RawFileStat>, CommandError> {
    let mut cursor = trim_leading_newlines(bytes);
    if cursor.is_empty() {
        return Ok(Vec::new());
    }

    let mut raw_entries = Vec::new();
    while cursor.starts_with(b":") {
        let Some(header) = next_nul_token(&mut cursor) else {
            break;
        };
        raw_entries.push(parse_raw_header(header, &mut cursor)?);
        cursor = trim_leading_newlines(cursor);
    }

    let mut numstat_entries = Vec::new();
    while !cursor.is_empty() {
        let Some(token) = next_nul_token(&mut cursor) else {
            break;
        };
        if token.is_empty() {
            continue;
        }
        numstat_entries.push(parse_numstat_entry(token, &mut cursor)?);
    }

    let mut used = vec![false; numstat_entries.len()];
    let mut stats = Vec::with_capacity(raw_entries.len());

    for (raw_idx, raw) in raw_entries.iter().enumerate() {
        let matched_idx = if raw_idx < numstat_entries.len()
            && !used[raw_idx]
            && numstat_entries[raw_idx].new_path_bytes == raw.new_path_bytes
            && numstat_entries[raw_idx].old_path_bytes == raw.old_path_bytes
        {
            Some(raw_idx)
        } else {
            find_matching_numstat_index(raw, &numstat_entries, &used)
        };

        let (is_binary, additions, deletions) = if let Some(idx) = matched_idx {
            used[idx] = true;
            let entry = &numstat_entries[idx];
            (entry.is_binary, entry.additions, entry.deletions)
        } else {
            (false, None, None)
        };

        stats.push(RawFileStat {
            file: ChangedFile {
                path: String::from_utf8_lossy(raw.new_path_bytes).into_owned(),
                old_path: raw
                    .old_path_bytes
                    .map(|old| String::from_utf8_lossy(old).into_owned()),
                path_bytes: raw.new_path_bytes.to_vec(),
                old_path_bytes: raw.old_path_bytes.map(<[u8]>::to_vec),
                status: raw.status,
                is_binary,
                additions,
                deletions,
            },
            old_mode: raw.old_mode.clone(),
            new_mode: raw.new_mode.clone(),
        });
    }

    Ok(stats)
}

/// Parses the output of `git show --format=tformat:... --raw --numstat -z`.
pub(crate) fn parse_commit_detail_z(bytes: &[u8]) -> Result<CommitDetail, CommandError> {
    let mut cursor = bytes;
    let mut header_fields = Vec::with_capacity(METADATA_FIELD_COUNT);
    for _ in 0..METADATA_FIELD_COUNT {
        let field = next_nul_token(&mut cursor).ok_or_else(|| {
            CommandError::internal("Incomplete commit metadata record from git show.")
        })?;
        header_fields.push(field);
    }

    let hash = String::from_utf8_lossy(header_fields[0]).trim().to_owned();
    if hash.is_empty() {
        return Err(CommandError::internal(
            "Commit detail record from git show had an empty hash.",
        ));
    }

    let parents_raw = String::from_utf8_lossy(header_fields[1]);
    let parents = parents_raw
        .split(' ')
        .filter(|parent| !parent.is_empty())
        .map(str::to_owned)
        .collect();

    let author_name = String::from_utf8_lossy(header_fields[2]).into_owned();
    let author_email = String::from_utf8_lossy(header_fields[3]).into_owned();

    let timestamp_raw = String::from_utf8_lossy(header_fields[4]);
    let author_timestamp = timestamp_raw.trim().parse::<i64>().map_err(|error| {
        CommandError::internal(format!(
            "Invalid commit timestamp `{}` for `{hash}`: {error}",
            timestamp_raw.trim()
        ))
    })?;

    let message = String::from_utf8_lossy(header_fields[5])
        .trim_end_matches(['\r', '\n'])
        .to_owned();

    let files = parse_raw_and_numstat_z(cursor)?
        .into_iter()
        .map(|stat| stat.file)
        .collect();

    Ok(CommitDetail {
        hash,
        parents,
        author_name,
        author_email,
        author_timestamp,
        message,
        files,
    })
}

/// Reads metadata and changed files for `commit_hash` in a single `git show`
/// invocation (never retried on failure, AC-093).
pub(crate) fn read_commit_detail(
    runner: &ProcessRunner,
    repo_path: &Path,
    commit_hash: &str,
) -> Result<CommitDetail, CommandError> {
    if !is_valid_commit_oid(commit_hash) {
        return Err(CommandError::internal(format!(
            "Invalid commit hash `{commit_hash}`."
        )));
    }

    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        [
            "show",
            "--no-show-signature",
            "--encoding=UTF-8",
            COMMIT_DETAIL_FORMAT,
            "--root",
            "--diff-merges=first-parent",
            "--find-renames",
            "--raw",
            "--numstat",
            "-z",
            commit_hash,
            "--",
        ],
    )?;

    parse_commit_detail_z(&output.stdout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::{ExecutableKind, PathSource, ResolvedExecutables, ShellEnv};
    use std::fs::{self, File};
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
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
    fn parses_commit_detail_with_multiline_message_renames_binary_and_empty_diff() {
        let mut raw = Vec::new();
        raw.extend_from_slice(
            b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\0\
bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb cccccccccccccccccccccccccccccccccccccccc\0\
Ada Lovelace\0ada@example.com\x001733600000\0feat: title line\n\nBody paragraph\n- bullet\n\0\
:100644 100644 1111111 2222222 R092\0old name.txt\0new name.txt\0\
:000000 100644 0000000 3333333 A\0docs/image.png\0\
:100644 000000 4444444 0000000 D\0removed.txt\0\
:100644 100644 5555555 6666666 M\0src/lib.rs\0\
2\t1\t\0old name.txt\0new name.txt\0\
-\t-\tdocs/image.png\0\
0\t5\tremoved.txt\0\
10\t3\tsrc/lib.rs\0",
        );

        let detail = parse_commit_detail_z(&raw).expect("parse commit detail");
        assert_eq!(detail.hash, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        assert_eq!(
            detail.parents,
            vec![
                "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                "cccccccccccccccccccccccccccccccccccccccc",
            ]
        );
        assert_eq!(detail.author_name, "Ada Lovelace");
        assert_eq!(detail.author_email, "ada@example.com");
        assert_eq!(detail.author_timestamp, 1_733_600_000);
        assert_eq!(
            detail.message,
            "feat: title line\n\nBody paragraph\n- bullet"
        );
        assert_eq!(
            detail.files,
            vec![
                ChangedFile {
                    path: "new name.txt".to_owned(),
                    old_path: Some("old name.txt".to_owned()),
                    path_bytes: b"new name.txt".to_vec(),
                    old_path_bytes: Some(b"old name.txt".to_vec()),
                    status: FileChangeStatus::Renamed,
                    is_binary: false,
                    additions: Some(2),
                    deletions: Some(1),
                },
                ChangedFile {
                    path: "docs/image.png".to_owned(),
                    old_path: None,
                    path_bytes: b"docs/image.png".to_vec(),
                    old_path_bytes: None,
                    status: FileChangeStatus::Added,
                    is_binary: true,
                    additions: None,
                    deletions: None,
                },
                ChangedFile {
                    path: "removed.txt".to_owned(),
                    old_path: None,
                    path_bytes: b"removed.txt".to_vec(),
                    old_path_bytes: None,
                    status: FileChangeStatus::Deleted,
                    is_binary: false,
                    additions: Some(0),
                    deletions: Some(5),
                },
                ChangedFile {
                    path: "src/lib.rs".to_owned(),
                    old_path: None,
                    path_bytes: b"src/lib.rs".to_vec(),
                    old_path_bytes: None,
                    status: FileChangeStatus::Modified,
                    is_binary: false,
                    additions: Some(10),
                    deletions: Some(3),
                },
            ]
        );

        let empty_commit = b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\0\0Ada\0ada@example.com\x001733600000\0empty commit\n\0";
        let empty_detail = parse_commit_detail_z(empty_commit).expect("parse empty commit");
        assert_eq!(empty_detail.parents, Vec::<String>::new());
        assert_eq!(empty_detail.files, Vec::<ChangedFile>::new());
    }

    #[test]
    fn parses_non_utf8_and_copy_status_gracefully() {
        let raw = b"1111111111111111111111111111111111111111\0\0\
Ren\xe9\0rene@example.com\x001700000000\0msg \xff\0\
:100644 100644 aaaaaaa bbbbbbb C085\0orig.txt\0copy\xff.txt\0\
3\t0\t\0orig.txt\0copy\xff.txt\0";
        let detail = parse_commit_detail_z(raw).expect("parse non-utf8");
        assert!(detail.author_name.contains('\u{FFFD}'));
        assert!(detail.message.contains('\u{FFFD}'));
        assert_eq!(detail.files.len(), 1);
        assert_eq!(detail.files[0].status, FileChangeStatus::Added);
        assert!(detail.files[0].path.contains('\u{FFFD}'));
        assert_eq!(detail.files[0].path_bytes, b"copy\xff.txt");
        assert_eq!(detail.files[0].additions, Some(3));
    }

    #[test]
    fn lists_root_commit_files_even_when_log_show_root_is_false() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).expect("create repo");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        runner
            .run_git(
                &repo,
                GitRunMode::Mutation,
                ["config", "log.showRoot", "false"],
            )
            .expect("set log.showRoot=false");
        fs::write(repo.join("init.txt"), "hello\n").expect("write file");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["add", "init.txt"])
            .expect("git add");
        let root_hash = run_git_commit(&runner, &repo, "root commit");

        let detail = read_commit_detail(&runner, &repo, &root_hash).expect("read root detail");
        assert_eq!(detail.files.len(), 1);
        assert_eq!(detail.files[0].path, "init.txt");
        assert_eq!(detail.files[0].status, FileChangeStatus::Added);
    }

    #[test]
    fn rejects_invalid_commit_oid_before_running_git() {
        let runner = ProcessRunner::new(Arc::new(ShellEnv::with_executables(
            std::ffi::OsString::new(),
            PathSource::LoginShell,
            ResolvedExecutables::default(),
        )));
        let err = read_commit_detail(&runner, Path::new("."), "not-a-hash")
            .expect_err("invalid hash must fail");
        assert!(err.message.contains("Invalid commit hash"));
    }

    fn setup_root_and_feature_repo(runner: &ProcessRunner, repo: &Path) -> (String, String) {
        runner
            .run_git(repo, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");

        // Root commit (AC-095): multiple files, all must be Added.
        fs::write(repo.join("alpha.txt"), "one\ntwo\n").expect("write alpha");
        fs::write(repo.join("keep.txt"), "keep\n").expect("write keep");
        fs::write(repo.join("remove.txt"), "bye\n").expect("write remove");
        runner
            .run_git(repo, GitRunMode::Mutation, ["add", "."])
            .expect("git add root");
        let root_hash = run_git_commit(runner, repo, "root commit\n\nwith body");

        runner
            .run_git(repo, GitRunMode::Mutation, ["switch", "-c", "feature"])
            .expect("switch feature");
        fs::write(repo.join("alpha.txt"), "one\nchanged\n").expect("modify alpha");
        fs::remove_file(repo.join("remove.txt")).expect("remove file");
        fs::write(
            repo.join("asset.bin"),
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x01",
        )
        .expect("write binary");
        runner
            .run_git(repo, GitRunMode::Mutation, ["add", "-A"])
            .expect("git add feature 1");
        runner
            .run_git(
                repo,
                GitRunMode::Mutation,
                ["mv", "keep.txt", "renamed.txt"],
            )
            .expect("git mv");
        let feature_hash = run_git_commit(runner, repo, "feature changes");
        (root_hash, feature_hash)
    }

    #[test]
    fn reads_root_rename_and_binary_commit_details_from_real_git() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).expect("create repo");
        let (root_hash, feature_hash) = setup_root_and_feature_repo(&runner, &repo);

        let root_detail = read_commit_detail(&runner, &repo, &root_hash).expect("read root");
        assert_eq!(root_detail.parents, Vec::<String>::new());
        assert_eq!(root_detail.message, "root commit\n\nwith body");
        assert_eq!(root_detail.files.len(), 3);
        assert!(
            root_detail
                .files
                .iter()
                .all(|file| file.status == FileChangeStatus::Added)
        );

        let feature_detail =
            read_commit_detail(&runner, &repo, &feature_hash).expect("read feature");
        assert_eq!(feature_detail.parents, vec![root_hash]);

        let renamed = feature_detail
            .files
            .iter()
            .find(|file| file.path == "renamed.txt")
            .expect("renamed file");
        assert_eq!(renamed.status, FileChangeStatus::Renamed);
        assert_eq!(renamed.old_path.as_deref(), Some("keep.txt"));

        let binary = feature_detail
            .files
            .iter()
            .find(|file| file.path == "asset.bin")
            .expect("binary file");
        assert_eq!(binary.status, FileChangeStatus::Added);
        assert!(binary.is_binary);
        assert_eq!(binary.additions, None);
        assert_eq!(binary.deletions, None);

        let deleted = feature_detail
            .files
            .iter()
            .find(|file| file.path == "remove.txt")
            .expect("deleted file");
        assert_eq!(deleted.status, FileChangeStatus::Deleted);
    }

    #[test]
    fn reads_merge_commit_changed_files_against_first_parent() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).expect("create repo");
        let (_root_hash, feature_hash) = setup_root_and_feature_repo(&runner, &repo);

        runner
            .run_git(&repo, GitRunMode::Mutation, ["switch", "main"])
            .expect("switch main");
        fs::write(repo.join("main-only.txt"), "from main\n").expect("write main-only");
        runner
            .run_git(&repo, GitRunMode::Mutation, ["add", "main-only.txt"])
            .expect("git add main-only");
        let main_hash = run_git_commit(&runner, &repo, "main advance");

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
                    "merge feature into main",
                    "feature",
                ],
            )
            .expect("git merge");
        let merge_rev = runner
            .run_git(&repo, GitRunMode::Read, ["rev-parse", "HEAD"])
            .expect("rev-parse merge");
        let merge_hash = String::from_utf8_lossy(&merge_rev.stdout).trim().to_owned();

        let merge_detail = read_commit_detail(&runner, &repo, &merge_hash).expect("read merge");
        assert_eq!(merge_detail.parents, vec![main_hash, feature_hash]);
        assert!(
            merge_detail
                .files
                .iter()
                .all(|file| file.path != "main-only.txt"),
            "first-parent diff must exclude files already on main: {:?}",
            merge_detail.files
        );
        assert!(
            merge_detail
                .files
                .iter()
                .any(|file| file.path == "asset.bin")
        );
        assert!(
            merge_detail
                .files
                .iter()
                .any(|file| file.path == "renamed.txt")
        );
    }

    #[test]
    fn deleted_commit_object_returns_git_error_and_runs_once() {
        let real_runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).expect("create repo");
        real_runner
            .run_git(&repo, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        fs::write(repo.join("broken.txt"), "hello world\n").expect("write file");
        real_runner
            .run_git(&repo, GitRunMode::Mutation, ["add", "broken.txt"])
            .expect("git add");
        let commit_hash = run_git_commit(&real_runner, &repo, "commit with missing tree");

        let tree_out = real_runner
            .run_git(
                &repo,
                GitRunMode::Read,
                ["rev-parse", &format!("{commit_hash}^{{tree}}")],
            )
            .expect("resolve tree oid");
        let tree_oid = String::from_utf8_lossy(&tree_out.stdout).trim().to_owned();
        let (dir_prefix, file_suffix) = tree_oid.split_at(2);
        let obj_path = repo.join(".git/objects").join(dir_prefix).join(file_suffix);
        let mut perms = fs::metadata(&obj_path).expect("stat object").permissions();
        #[expect(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        fs::set_permissions(&obj_path, perms).expect("chmod object");
        fs::remove_file(&obj_path).expect("delete tree object");

        // Wrap real git to count `git show` invocations (AC-093).
        let real_git_path = real_runner
            .shell_env()
            .executable(ExecutableKind::Git)
            .expect("git path")
            .to_path_buf();
        let show_counter = temp.path().join("show-count");
        let wrapper_path = temp.path().join("git");
        let mut script = File::create(&wrapper_path).expect("create wrapper");
        writeln!(
            script,
            "#!/bin/sh\nif [ \"$1\" = \"show\" ]; then\n  printf '1\\n' >> \"{}\"\nfi\nexec \"{}\" \"$@\"",
            show_counter.display(),
            real_git_path.display(),
        )
        .expect("write wrapper");
        let mut wrapper_perms = fs::metadata(&wrapper_path).expect("stat").permissions();
        wrapper_perms.set_mode(0o755);
        fs::set_permissions(&wrapper_path, wrapper_perms).expect("chmod wrapper");

        let counting_runner = ProcessRunner::new(Arc::new(ShellEnv::with_executables(
            PathBuf::from(temp.path()).into_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(wrapper_path),
                gh: None,
                paradev: None,
            },
        )));

        let err = read_commit_detail(&counting_runner, &repo, &commit_hash)
            .expect_err("missing tree object must fail");
        assert!(!err.output.is_empty(), "expected git error output");
        assert_eq!(
            fs::read_to_string(&show_counter)
                .expect("read counter")
                .lines()
                .count(),
            1,
            "failed git show must run exactly once (AC-093)"
        );
    }
}
