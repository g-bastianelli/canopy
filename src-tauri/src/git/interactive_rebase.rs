use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::fmt::Write as _;
use std::fs::{self, DirBuilder};
use std::io;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::history::is_valid_commit_oid;
use crate::git::history_changes::{
    EMPTY_TREE_OID, collect_diff_paths, collect_merge_tree_paths, collect_nul_paths, count_commits,
    count_replayed_commits_on_upstream, ensure_current_branch_matches, ensure_no_ignored_collision,
    ensure_no_operation_in_progress, is_ancestor, read_current_branch, read_upstream,
    resolve_commit, trimmed_stdout,
};
use crate::git::operations::{OperationActionResult, classify_started_operation};
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::git::status::{RepositoryOperation, resolve_git_dir};

const CANOPY_REBASE_DIR_NAME: &str = "canopy-rebase";
const CANOPY_REBASE_MESSAGES_DIR: &str = "messages";
const CANOPY_REBASE_SRC_ENV: &str = "CANOPY_REBASE_SRC";
const CANOPY_REBASE_EXPECTED_HEAD_ENV: &str = "CANOPY_REBASE_EXPECTED_HEAD";
const CANOPY_REBASE_EXPECTED_BRANCH_ENV: &str = "CANOPY_REBASE_EXPECTED_BRANCH";
pub(crate) const CANOPY_REBASE_DIR_ENV: &str = "CANOPY_REBASE_DIR";

/// Constant POSIX shell command passed as `GIT_SEQUENCE_EDITOR` (D8).
/// Verifies Git's `orig-head` and `head-name` match the confirmed checkout
/// before writing the staged todo so externally added commits are never dropped.
const SEQUENCE_EDITOR_CMD: &str = "/bin/sh -c 'set -eu; rd=\"$(dirname -- \"$1\")\"; oh=\"$(cat -- \"$rd/orig-head\" 2>/dev/null || true)\"; hn=\"$(cat -- \"$rd/head-name\" 2>/dev/null || true)\"; if [ \"$oh\" != \"$CANOPY_REBASE_EXPECTED_HEAD\" ] || [ \"$hn\" != \"$CANOPY_REBASE_EXPECTED_BRANCH\" ]; then echo \"Branch or HEAD changed before interactive rebase started. Reload and try again.\" >&2; exit 1; fi; d=\"$rd/canopy-rebase\"; rm -rf -- \"$d\"; mkdir -p -- \"$d\"; if [ -d \"$CANOPY_REBASE_SRC/messages\" ]; then cp -R -- \"$CANOPY_REBASE_SRC/messages\" \"$d/messages\"; fi; cp -f -- \"$CANOPY_REBASE_SRC/todo\" \"$1\"' _";

/// Constant POSIX shell command passed as `GIT_EDITOR` during interactive rebase
/// and subsequent `--continue` / `--skip` steps with `-c commit.cleanup=verbatim`
/// (D8, AC-059, AC-078, AC-090). Canopy writes a message file for every non-drop
/// step so `commit.verbose=true`, `core.commentChar=auto`, and `#`-prefixed
/// lines never corrupt or leak into commit messages.
pub(crate) const INTERACTIVE_REBASE_MESSAGE_EDITOR_CMD: &str = "/bin/sh -c 'set -eu; d=\"$CANOPY_REBASE_DIR/../done\"; [ -f \"$d\" ] || exit 0; o=\"\"; while IFS=\" \" read -r c h _r || [ -n \"$c\" ]; do case \"$c\" in pick|p|reword|r|squash|s|fixup|f|drop|d|edit|e) o=\"$h\" ;; esac; done < \"$d\"; case \"$o\" in \"\"|*[!0-9a-fA-F]*) exit 0 ;; esac; f=\"$CANOPY_REBASE_DIR/messages/$o.msg\"; if [ -f \"$f\" ]; then cp -f -- \"$f\" \"$1\"; fi' _";

/// Action applied to one commit in an interactive rebase todo list (AC-058).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum InteractiveRebaseAction {
    Pick,
    Reword,
    Squash,
    Fixup,
    Drop,
}

impl InteractiveRebaseAction {
    const fn keyword(self) -> &'static str {
        match self {
            Self::Pick => "pick",
            Self::Reword => "reword",
            Self::Squash => "squash",
            Self::Fixup => "fixup",
            Self::Drop => "drop",
        }
    }
}

/// One commit in the interactive rebase range, oldest first (AC-058).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveRebaseCommit {
    pub oid: String,
    pub short_oid: String,
    pub subject: String,
    pub message: String,
    pub author_name: String,
}

/// Inspected range for starting an interactive rebase from an ancestor of `HEAD`
/// (AC-058, AC-060, AC-061).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveRebasePlan {
    pub branch: String,
    pub branch_ref: String,
    pub head_oid: String,
    pub base_oid: String,
    pub base_short_oid: String,
    pub base_subject: String,
    pub commits: Vec<InteractiveRebaseCommit>,
    pub upstream: Option<String>,
    pub upstream_commit_count: u32,
}

/// One confirmed todo entry sent from the interactive rebase editor (AC-059).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveRebaseEntry {
    pub oid: String,
    pub action: InteractiveRebaseAction,
    pub message: Option<String>,
}

/// Validated expectations for inspecting an interactive rebase range.
pub(crate) struct InspectInteractiveRebaseArgs<'a> {
    pub(crate) base_commit: &'a str,
    pub(crate) expected_head_ref: &'a str,
    pub(crate) expected_head_oid: &'a str,
}

/// Validated expectations and confirmed todo list for starting an interactive rebase.
pub(crate) struct StartInteractiveRebaseArgs<'a> {
    pub(crate) base_oid: &'a str,
    pub(crate) expected_branch_ref: &'a str,
    pub(crate) expected_head_oid: &'a str,
    pub(crate) expected_upstream_commit_count: u32,
    pub(crate) entries: &'a [InteractiveRebaseEntry],
}

static STAGING_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

struct StagingDir {
    path: PathBuf,
}

impl StagingDir {
    fn create() -> io::Result<Self> {
        let base = std::env::temp_dir();
        let pid = std::process::id();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        for _ in 0..32 {
            let seq = STAGING_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
            let candidate = base.join(format!("canopy-rebase-{pid}-{nanos}-{seq}"));
            let mut builder = DirBuilder::new();
            builder.mode(0o700);
            match builder.create(&candidate) {
                Ok(()) => return Ok(Self { path: candidate }),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "exhausted unique temporary directory names",
        ))
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for StagingDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// Returns Canopy's persisted interactive-rebase message directory inside
/// `<git-dir>/rebase-merge/` when an active interactive rebase started by Canopy
/// has prepared message files for `--continue` / `--skip` (AC-078).
pub(crate) fn active_interactive_rebase_dir(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Option<PathBuf> {
    let git_dir = resolve_git_dir(runner, repo_path).ok()?;
    let canopy_dir = git_dir.join("rebase-merge").join(CANOPY_REBASE_DIR_NAME);
    canopy_dir
        .join(CANOPY_REBASE_MESSAGES_DIR)
        .is_dir()
        .then_some(canopy_dir)
}

/// Parses todo commands (`<cmd> <arg>`) from `git-rebase-todo` or `done`.
fn parse_todo_commands(todo_text: &str) -> Vec<(&str, &str)> {
    let mut commands = Vec::new();
    for line in todo_text.lines() {
        let mut parts = line.split_whitespace();
        let Some(cmd) = parts.next() else {
            continue;
        };
        let Some(arg) = parts.next() else {
            continue;
        };
        if matches!(
            cmd,
            "pick"
                | "p"
                | "reword"
                | "r"
                | "squash"
                | "s"
                | "fixup"
                | "f"
                | "drop"
                | "d"
                | "edit"
                | "e"
        ) {
            commands.push((cmd, arg));
        }
    }
    commands
}

fn read_last_done_command(rebase_merge_dir: &Path) -> Option<String> {
    let done_bytes = fs::read(rebase_merge_dir.join("done")).ok()?;
    let done_text = String::from_utf8_lossy(&done_bytes);
    parse_todo_commands(&done_text)
        .last()
        .map(|(cmd, _)| (*cmd).to_owned())
}

fn ensure_resume_preserves_squash_anchor(
    runner: &ProcessRunner,
    repo_path: &Path,
    rebase_merge_dir: &Path,
    remaining: &[(&str, &str)],
    is_skip: bool,
) -> Result<(), CommandError> {
    let stopped_is_anchor = matches!(
        read_last_done_command(rebase_merge_dir).as_deref(),
        Some("pick" | "p" | "reword" | "r")
    );
    let next_non_drop_is_combine = remaining
        .iter()
        .find(|(cmd, _)| !matches!(*cmd, "drop" | "d"))
        .is_some_and(|(cmd, _)| matches!(*cmd, "squash" | "s" | "fixup" | "f"));
    if !stopped_is_anchor || !next_non_drop_is_combine {
        return Ok(());
    }
    let will_drop_anchor = if is_skip {
        true
    } else {
        let staged_diff = runner.run_git_output(
            repo_path,
            GitRunMode::Read,
            ["diff", "--cached", "--quiet", "--"],
        )?;
        staged_diff.exit_code != Some(1)
    };
    if !will_drop_anchor {
        return Ok(());
    }
    let onto_oid = fs::read(rebase_merge_dir.join("onto"))
        .ok()
        .map(|b| String::from_utf8_lossy(&b).trim().to_owned());
    let head_oid = resolve_commit(runner, repo_path, "HEAD")?;
    let target_noun = if onto_oid.is_some() && head_oid == onto_oid {
        "the base commit outside the rebase range"
    } else {
        "an earlier commit instead of its intended anchor"
    };
    let verb = if is_skip {
        "skip this commit"
    } else {
        "continue with no changes"
    };
    Err(CommandError::internal(format!(
        "Cannot {verb} while a following squash or fixup entry remains, because that would combine it into {target_noun}. Abort the rebase and adjust the list instead."
    )))
}

/// Guards Canopy's interactive rebase `--continue` and `--skip` steps before
/// invoking Git: protects squash/fixup anchors (both `onto` and earlier commits)
/// and rechecks untracked/ignored collisions against remaining replay commits.
pub(crate) fn ensure_resume_safe_for_canopy_rebase(
    runner: &ProcessRunner,
    repo_path: &Path,
    canopy_rebase_dir: &Path,
    is_skip: bool,
) -> Result<(), CommandError> {
    let Some(rebase_merge_dir) = canopy_rebase_dir.parent() else {
        return Ok(());
    };
    let Ok(todo_bytes) = fs::read(rebase_merge_dir.join("git-rebase-todo")) else {
        return Ok(());
    };
    let todo_text = String::from_utf8_lossy(&todo_bytes);
    let remaining = parse_todo_commands(&todo_text);

    ensure_resume_preserves_squash_anchor(
        runner,
        repo_path,
        rebase_merge_dir,
        &remaining,
        is_skip,
    )?;

    let remaining_kept_oids: Vec<&str> = remaining
        .iter()
        .filter(|(cmd, oid)| !matches!(*cmd, "drop" | "d") && is_valid_commit_oid(oid))
        .map(|(_, oid)| *oid)
        .collect();
    if !remaining_kept_oids.is_empty() {
        let mut touched_paths = BTreeSet::new();
        let mut log_args = vec![
            "log",
            "--no-walk=unsorted",
            "--no-show-signature",
            "--format=",
            "--name-only",
            "-z",
        ];
        log_args.extend_from_slice(&remaining_kept_oids);
        log_args.push("--");
        let log_paths = runner.run_git(repo_path, GitRunMode::Read, log_args)?;
        collect_nul_paths(&log_paths.stdout, &mut touched_paths);
        if let Some(colliding) = find_untracked_path_collision(runner, repo_path, &touched_paths)? {
            return Err(CommandError::internal(format!(
                "Cannot resume interactive rebase because untracked file `{colliding}` would be overwritten. Move or remove it first."
            )));
        }
        ensure_no_ignored_collision(
            runner,
            repo_path,
            &touched_paths,
            "resume interactive rebase",
        )?;
    }

    Ok(())
}

fn short_oid(oid: &str) -> String {
    oid.get(..7).unwrap_or(oid).to_owned()
}

fn normalize_commit_message(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n");
    let trimmed = normalized.trim_end_matches('\n');
    format!("{trimmed}\n")
}

fn ensure_no_merge_commits_in_range(
    runner: &ProcessRunner,
    repo_path: &Path,
    base_oid: &str,
    head_oid: &str,
) -> Result<(), CommandError> {
    let range = format!("{base_oid}..{head_oid}");
    let merge_count = count_commits(runner, repo_path, &["--min-parents=2", &range])?;
    if merge_count > 0 {
        let short = short_oid(base_oid);
        let noun = if merge_count == 1 {
            "1 merge commit".to_owned()
        } else {
            format!("{merge_count} merge commits")
        };
        return Err(CommandError::internal(format!(
            "Cannot interactively rebase from {short} because the range contains {noun}, and Canopy does not support rebasing across merge commits."
        )));
    }
    Ok(())
}

fn validate_base_ancestor(
    runner: &ProcessRunner,
    repo_path: &Path,
    base_commit: &str,
    head_oid: &str,
    branch_name: &str,
) -> Result<String, CommandError> {
    if !is_valid_commit_oid(base_commit) {
        return Err(CommandError::internal(format!(
            "`{base_commit}` is not a full commit hash."
        )));
    }
    let Some(base_oid) = resolve_commit(runner, repo_path, base_commit)? else {
        return Err(CommandError::internal(format!(
            "Commit {} is not in this repository.",
            short_oid(base_commit)
        )));
    };
    if base_oid == head_oid {
        return Err(CommandError::internal(
            "Select an ancestor commit before HEAD to start an interactive rebase.",
        ));
    }
    if !is_ancestor(runner, repo_path, &base_oid, head_oid)? {
        return Err(CommandError::internal(format!(
            "Commit {} is not an ancestor of {branch_name}.",
            short_oid(&base_oid)
        )));
    }
    Ok(base_oid)
}

/// Parses `git log -z --reverse --no-show-signature --format=%H%x00%s%x00%an%x00%B`
/// into oldest-first commits with their full commit messages. NUL framing avoids
/// truncation when subjects, authors, or bodies contain ASCII control bytes (`0x1e`/`0x1f`).
pub(crate) fn parse_interactive_rebase_commits(stdout: &[u8]) -> Vec<InteractiveRebaseCommit> {
    let mut fields = stdout.split(|&byte| byte == b'\0');
    let mut commits = Vec::new();
    while let Some(raw_oid) = fields.next() {
        let oid = String::from_utf8_lossy(raw_oid).trim().to_owned();
        if oid.is_empty() {
            continue;
        }
        let Some(raw_subject) = fields.next() else {
            break;
        };
        let Some(raw_author) = fields.next() else {
            break;
        };
        let Some(raw_message) = fields.next() else {
            break;
        };
        let subject = String::from_utf8_lossy(raw_subject).into_owned();
        let author_name = String::from_utf8_lossy(raw_author).into_owned();
        let message = String::from_utf8_lossy(raw_message)
            .replace("\r\n", "\n")
            .trim_end_matches('\n')
            .to_owned();
        commits.push(InteractiveRebaseCommit {
            short_oid: short_oid(&oid),
            oid,
            subject,
            message,
            author_name,
        });
    }
    commits
}

/// Renders the exact `git-rebase-todo` file for the confirmed list.
pub(crate) fn render_interactive_rebase_todo(entries: &[InteractiveRebaseEntry]) -> String {
    let mut out = String::new();
    for entry in entries {
        let _ = writeln!(out, "{} {}", entry.action.keyword(), entry.oid);
    }
    out
}

/// Validates a confirmed interactive rebase list against the live commits in
/// `base..HEAD` and builds the exact `oid -> message` map for every non-drop
/// entry used by `GIT_EDITOR` during the rebase and any `--continue` / `--skip`
/// steps. `original_messages` supplies each commit's `%B` so `pick` and `fixup`
/// steps also bypass Git's comment/verbose template cleanup cleanly.
pub(crate) fn validate_and_build_messages(
    expected_oids: &[String],
    original_messages: &BTreeMap<String, String>,
    entries: &[InteractiveRebaseEntry],
) -> Result<BTreeMap<String, String>, CommandError> {
    if entries.is_empty() {
        return Err(CommandError::internal(
            "Interactive rebase list cannot be empty.",
        ));
    }
    if matches!(
        entries[0].action,
        InteractiveRebaseAction::Squash | InteractiveRebaseAction::Fixup
    ) {
        return Err(CommandError::internal(
            "The first commit has no earlier commit to be combined with.",
        ));
    }

    let expected_set: BTreeSet<&str> = expected_oids.iter().map(String::as_str).collect();
    let mut seen = BTreeSet::new();
    for entry in entries {
        if !is_valid_commit_oid(&entry.oid) {
            return Err(CommandError::internal(format!(
                "`{}` is not a full commit hash.",
                entry.oid
            )));
        }
        if !seen.insert(entry.oid.as_str()) {
            return Err(CommandError::internal(format!(
                "Commit {} appears more than once in the interactive rebase list.",
                short_oid(&entry.oid)
            )));
        }
        if !expected_set.contains(entry.oid.as_str()) {
            return Err(CommandError::internal(format!(
                "Commit {} is not in the interactive rebase range. Reload and try again.",
                short_oid(&entry.oid)
            )));
        }
    }
    if seen.len() != expected_set.len() {
        return Err(CommandError::internal(
            "The interactive rebase list no longer matches the commits on this branch. Reload and try again.",
        ));
    }

    build_message_map(entries, original_messages)
}

fn flush_squash_group(
    group_has_squash: bool,
    group_squash_message: Option<String>,
    group_squash_and_trailing_fixups: &[&str],
    messages: &mut BTreeMap<String, String>,
) -> Result<(), CommandError> {
    if !group_has_squash {
        return Ok(());
    }
    let Some(raw_message) = group_squash_message else {
        return Err(CommandError::internal(
            "Enter a commit message for every combined squash commit.",
        ));
    };
    let normalized = normalize_commit_message(&raw_message);
    for oid in group_squash_and_trailing_fixups {
        messages.insert((*oid).to_owned(), normalized.clone());
    }
    Ok(())
}

fn build_message_map(
    entries: &[InteractiveRebaseEntry],
    original_messages: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, CommandError> {
    let mut messages = BTreeMap::new();
    let mut current_anchor_message: Option<String> = None;
    let mut group_has_squash = false;
    let mut group_squash_message: Option<String> = None;
    let mut group_squash_and_trailing_fixups: Vec<&str> = Vec::new();

    for entry in entries {
        match entry.action {
            InteractiveRebaseAction::Drop => {}
            InteractiveRebaseAction::Pick => {
                flush_squash_group(
                    group_has_squash,
                    group_squash_message.take(),
                    &group_squash_and_trailing_fixups,
                    &mut messages,
                )?;
                group_has_squash = false;
                group_squash_and_trailing_fixups.clear();
                let anchor_msg = original_messages
                    .get(&entry.oid)
                    .map(|raw| normalize_commit_message(raw));
                if let Some(msg) = &anchor_msg {
                    messages.insert(entry.oid.clone(), msg.clone());
                }
                current_anchor_message = anchor_msg.or_else(|| Some(String::new()));
            }
            InteractiveRebaseAction::Reword => {
                flush_squash_group(
                    group_has_squash,
                    group_squash_message.take(),
                    &group_squash_and_trailing_fixups,
                    &mut messages,
                )?;
                group_has_squash = false;
                group_squash_and_trailing_fixups.clear();

                let Some(raw) = entry.message.as_deref() else {
                    return Err(CommandError::internal(format!(
                        "Enter a commit message for reword {}.",
                        short_oid(&entry.oid)
                    )));
                };
                if raw.trim().is_empty() {
                    return Err(CommandError::internal(format!(
                        "Enter a non-empty commit message for reword {}.",
                        short_oid(&entry.oid)
                    )));
                }
                let normalized = normalize_commit_message(raw);
                messages.insert(entry.oid.clone(), normalized.clone());
                current_anchor_message = Some(normalized);
            }
            InteractiveRebaseAction::Squash => {
                if current_anchor_message.is_none() {
                    return Err(CommandError::internal(
                        "Cannot combine a commit when every earlier commit is dropped.",
                    ));
                }
                group_has_squash = true;
                group_squash_and_trailing_fixups.push(entry.oid.as_str());
                if let Some(raw) = entry.message.as_deref() {
                    if raw.trim().is_empty() {
                        return Err(CommandError::internal(
                            "Enter a non-empty commit message for every combined squash commit.",
                        ));
                    }
                    group_squash_message = Some(raw.to_owned());
                }
            }
            InteractiveRebaseAction::Fixup => {
                let Some(anchor_msg) = current_anchor_message.as_ref() else {
                    return Err(CommandError::internal(
                        "Cannot combine a commit when every earlier commit is dropped.",
                    ));
                };
                // Git runs GIT_EDITOR after a trailing fixup that closes a squash
                // group, or after a conflicted non-squash fixup; populate both so
                // neither inherits verbose diffs or comment-char guesses.
                if group_has_squash {
                    group_squash_and_trailing_fixups.push(entry.oid.as_str());
                } else if !anchor_msg.is_empty() {
                    messages.insert(entry.oid.clone(), anchor_msg.clone());
                }
            }
        }
    }

    flush_squash_group(
        group_has_squash,
        group_squash_message,
        &group_squash_and_trailing_fixups,
        &mut messages,
    )?;

    Ok(messages)
}

fn is_repo_ignore_case(runner: &ProcessRunner, repo_path: &Path) -> bool {
    runner
        .run_git_output(
            repo_path,
            GitRunMode::Read,
            ["config", "--bool", "--get", "core.ignorecase"],
        )
        .ok()
        .filter(|output| output.success)
        .is_some_and(|output| trimmed_stdout(&output).eq_ignore_ascii_case("true"))
}

fn trim_trailing_slashes(path: &[u8]) -> &[u8] {
    let mut end = path.len();
    while end > 0 && path[end - 1] == b'/' {
        end -= 1;
    }
    &path[..end]
}

fn path_bytes_eq(left: &[u8], right: &[u8], ignore_case: bool) -> bool {
    if !ignore_case {
        return left == right;
    }
    match (std::str::from_utf8(left), std::str::from_utf8(right)) {
        (Ok(a), Ok(b)) => a.to_lowercase() == b.to_lowercase(),
        _ => left.eq_ignore_ascii_case(right),
    }
}

fn has_path_prefix(path: &[u8], prefix: &[u8], ignore_case: bool) -> bool {
    if path.len() <= prefix.len() || path.get(prefix.len()) != Some(&b'/') {
        return false;
    }
    path_bytes_eq(&path[..prefix.len()], prefix, ignore_case)
}

fn find_untracked_path_collision(
    runner: &ProcessRunner,
    repo_path: &Path,
    touched_paths: &BTreeSet<Vec<u8>>,
) -> Result<Option<String>, CommandError> {
    if touched_paths.is_empty() {
        return Ok(None);
    }
    let ignore_case = is_repo_ignore_case(runner, repo_path);
    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        [
            "--literal-pathspecs",
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
        ],
    )?;
    for raw_untracked in output.stdout.split(|&byte| byte == b'\0') {
        let untracked = trim_trailing_slashes(raw_untracked);
        if untracked.is_empty() {
            continue;
        }
        let collides = touched_paths.iter().any(|raw_target| {
            let target = trim_trailing_slashes(raw_target);
            !target.is_empty()
                && (path_bytes_eq(untracked, target, ignore_case)
                    || has_path_prefix(untracked, target, ignore_case)
                    || has_path_prefix(target, untracked, ignore_case))
        });
        if collides {
            return Ok(Some(String::from_utf8_lossy(untracked).into_owned()));
        }
    }
    Ok(None)
}

fn ensure_interactive_rebase_no_path_collision(
    runner: &ProcessRunner,
    repo_path: &Path,
    head_oid: &str,
    base_oid: &str,
    expected_oids: &[String],
    entries: &[InteractiveRebaseEntry],
) -> Result<(), CommandError> {
    let mut touched_paths = BTreeSet::new();
    collect_diff_paths(runner, repo_path, head_oid, base_oid, &mut touched_paths)?;

    // Collect paths only from retained (non-drop) entries so files touched
    // exclusively by dropped commits do not trigger false refusals.
    let kept_oids: Vec<&str> = entries
        .iter()
        .filter(|entry| entry.action != InteractiveRebaseAction::Drop)
        .map(|entry| entry.oid.as_str())
        .collect();
    if !kept_oids.is_empty() {
        let mut log_args = vec![
            "log",
            "--no-walk=unsorted",
            "--no-show-signature",
            "--format=",
            "--name-only",
            "-z",
        ];
        log_args.extend_from_slice(&kept_oids);
        log_args.push("--");
        let log_paths = runner.run_git(repo_path, GitRunMode::Read, log_args)?;
        collect_nul_paths(&log_paths.stdout, &mut touched_paths);
    }

    // For entries replayed in their original order on their original parent,
    // `git log --name-only` already covers every touched path with zero extra
    // subprocesses. Only simulate merges once order or drops diverge.
    let mut current_tree = base_oid.to_owned();
    let mut orig_idx = 0_usize;
    let mut diverged = false;
    for entry in entries {
        if entry.action == InteractiveRebaseAction::Drop {
            diverged = true;
            continue;
        }
        if !diverged && expected_oids.get(orig_idx).map(String::as_str) == Some(entry.oid.as_str())
        {
            current_tree.clone_from(&entry.oid);
            orig_idx += 1;
            continue;
        }
        diverged = true;
        let parent_spec = format!("{}^", entry.oid);
        let base = resolve_commit(runner, repo_path, &parent_spec)?
            .unwrap_or_else(|| EMPTY_TREE_OID.to_owned());
        let Some((next_tree, has_conflicts)) = collect_merge_tree_paths(
            runner,
            repo_path,
            Some(&base),
            &current_tree,
            &entry.oid,
            &mut touched_paths,
        )?
        else {
            break;
        };
        current_tree = next_tree;
        if has_conflicts {
            break;
        }
    }
    if let Some(colliding) = find_untracked_path_collision(runner, repo_path, &touched_paths)? {
        return Err(CommandError::internal(format!(
            "Cannot interactively rebase because untracked file `{colliding}` would be overwritten. Move, commit, or remove it first."
        )));
    }
    ensure_no_ignored_collision(runner, repo_path, &touched_paths, "interactively rebase")
}

fn read_range_commits(
    runner: &ProcessRunner,
    repo_path: &Path,
    base_oid: &str,
    head_oid: &str,
) -> Result<Vec<InteractiveRebaseCommit>, CommandError> {
    let range = format!("{base_oid}..{head_oid}");
    let log_output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        [
            "log",
            "-z",
            "--reverse",
            "--no-show-signature",
            "--format=%H%x00%s%x00%an%x00%B",
            &range,
            "--",
        ],
    )?;
    Ok(parse_interactive_rebase_commits(&log_output.stdout))
}

/// Inspects the commits after `base_commit` up to `HEAD` (oldest first), refuses
/// ranges containing a merge commit (AC-060), and counts commits already on the
/// current branch's upstream (AC-061).
pub(crate) fn inspect_interactive_rebase(
    runner: &ProcessRunner,
    repo_path: &Path,
    args: &InspectInteractiveRebaseArgs<'_>,
) -> Result<InteractiveRebasePlan, CommandError> {
    ensure_no_operation_in_progress(runner, repo_path)?;
    let current = read_current_branch(runner, repo_path, "interactively rebase")?;
    ensure_current_branch_matches(
        &current,
        args.expected_head_ref,
        args.expected_head_oid,
        "since the menu was opened",
    )?;
    let base_oid = validate_base_ancestor(
        runner,
        repo_path,
        args.base_commit,
        &current.head_oid,
        &current.name,
    )?;
    ensure_no_merge_commits_in_range(runner, repo_path, &base_oid, &current.head_oid)?;

    let commits = read_range_commits(runner, repo_path, &base_oid, &current.head_oid)?;
    if commits.is_empty() {
        return Err(CommandError::internal(format!(
            "No commits to rebase between {} and {}.",
            short_oid(&base_oid),
            current.name
        )));
    }

    let base_subject_out = runner.run_git(
        repo_path,
        GitRunMode::Read,
        [
            "log",
            "-1",
            "--no-show-signature",
            "--format=%s",
            "--end-of-options",
            &base_oid,
            "--",
        ],
    )?;
    let base_subject = trimmed_stdout(&base_subject_out);

    let (upstream, upstream_commit_count) = match read_upstream(runner, repo_path)? {
        None => (None, 0),
        Some((name, upstream_oid)) => {
            let count = count_replayed_commits_on_upstream(
                runner,
                repo_path,
                &current.head_oid,
                &upstream_oid,
                &base_oid,
            )?;
            (Some(name), count)
        }
    };

    Ok(InteractiveRebasePlan {
        branch: current.name,
        branch_ref: current.ref_name,
        head_oid: current.head_oid,
        base_short_oid: short_oid(&base_oid),
        base_oid,
        base_subject,
        commits,
        upstream,
        upstream_commit_count,
    })
}

fn write_staged_rebase_files(
    entries: &[InteractiveRebaseEntry],
    message_files: &BTreeMap<String, String>,
) -> Result<StagingDir, CommandError> {
    let staging_dir = StagingDir::create().map_err(|error| {
        CommandError::internal(format!(
            "Failed to create temporary directory for interactive rebase: {error}"
        ))
    })?;
    let todo = render_interactive_rebase_todo(entries);
    fs::write(staging_dir.path().join("todo"), todo).map_err(|error| {
        CommandError::internal(format!("Failed to write interactive rebase todo: {error}"))
    })?;
    let messages_dir = staging_dir.path().join(CANOPY_REBASE_MESSAGES_DIR);
    fs::create_dir_all(&messages_dir).map_err(|error| {
        CommandError::internal(format!(
            "Failed to create interactive rebase messages directory: {error}"
        ))
    })?;
    for (oid, content) in message_files {
        fs::write(messages_dir.join(format!("{oid}.msg")), content).map_err(|error| {
            CommandError::internal(format!(
                "Failed to write commit message for {}: {error}",
                short_oid(oid)
            ))
        })?;
    }
    Ok(staging_dir)
}

/// Runs `git rebase -i` using `GIT_SEQUENCE_EDITOR` and `GIT_EDITOR` from the
/// process environment so the branch is rewritten exactly as the confirmed list
/// describes without opening any external editor (AC-059, AC-060, AC-061, AC-078, D8).
pub(crate) fn start_interactive_rebase(
    runner: &ProcessRunner,
    repo_path: &Path,
    args: &StartInteractiveRebaseArgs<'_>,
) -> Result<OperationActionResult, CommandError> {
    ensure_no_operation_in_progress(runner, repo_path)?;
    let current = read_current_branch(runner, repo_path, "interactively rebase")?;
    ensure_current_branch_matches(
        &current,
        args.expected_branch_ref,
        args.expected_head_oid,
        "since the interactive rebase was prepared",
    )?;
    let base_oid = validate_base_ancestor(
        runner,
        repo_path,
        args.base_oid,
        &current.head_oid,
        &current.name,
    )?;
    ensure_no_merge_commits_in_range(runner, repo_path, &base_oid, &current.head_oid)?;

    if let Some((upstream_name, upstream_oid)) = read_upstream(runner, repo_path)? {
        let live_upstream_count = count_replayed_commits_on_upstream(
            runner,
            repo_path,
            &current.head_oid,
            &upstream_oid,
            &base_oid,
        )?;
        if live_upstream_count > args.expected_upstream_commit_count {
            return Err(CommandError::internal(format!(
                "Commits on {upstream_name} changed since the interactive rebase was prepared. Try again."
            )));
        }
    }

    let live_commits = read_range_commits(runner, repo_path, &base_oid, &current.head_oid)?;
    let expected_oids: Vec<String> = live_commits.iter().map(|c| c.oid.clone()).collect();
    let original_messages: BTreeMap<String, String> = live_commits
        .into_iter()
        .map(|c| (c.oid, c.message))
        .collect();
    let message_files =
        validate_and_build_messages(&expected_oids, &original_messages, args.entries)?;

    ensure_interactive_rebase_no_path_collision(
        runner,
        repo_path,
        &current.head_oid,
        &base_oid,
        &expected_oids,
        args.entries,
    )?;

    // Revalidate branch and HEAD immediately before launching git, in addition
    // to the atomic `orig-head` / `head-name` guard inside GIT_SEQUENCE_EDITOR.
    let live_current = read_current_branch(runner, repo_path, "interactively rebase")?;
    ensure_current_branch_matches(
        &live_current,
        args.expected_branch_ref,
        args.expected_head_oid,
        "since the interactive rebase was prepared",
    )?;

    let staging_dir = write_staged_rebase_files(args.entries, &message_files)?;

    let git_dir = resolve_git_dir(runner, repo_path)?;
    let canopy_rebase_dir = git_dir.join("rebase-merge").join(CANOPY_REBASE_DIR_NAME);

    let env_overrides: [(&str, &OsStr); 6] = [
        (CANOPY_REBASE_SRC_ENV, staging_dir.path().as_os_str()),
        (CANOPY_REBASE_DIR_ENV, canopy_rebase_dir.as_os_str()),
        (
            CANOPY_REBASE_EXPECTED_HEAD_ENV,
            OsStr::new(&live_current.head_oid),
        ),
        (
            CANOPY_REBASE_EXPECTED_BRANCH_ENV,
            OsStr::new(&live_current.ref_name),
        ),
        ("GIT_SEQUENCE_EDITOR", OsStr::new(SEQUENCE_EDITOR_CMD)),
        (
            "GIT_EDITOR",
            OsStr::new(INTERACTIVE_REBASE_MESSAGE_EDITOR_CMD),
        ),
    ];

    let output = runner.run_git_output_with_env(
        repo_path,
        GitRunMode::Mutation,
        [
            "-c",
            "commit.cleanup=verbatim",
            "rebase",
            "-i",
            "--no-autosquash",
            "--no-rebase-merges",
            "--no-update-refs",
            "--end-of-options",
            &base_oid,
        ],
        env_overrides,
    )?;

    classify_started_operation(runner, repo_path, RepositoryOperation::Rebase, output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::operations::{OperationActionOutcome, continue_operation};
    use crate::git::status::read_working_copy_status;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::os::unix::fs::PermissionsExt;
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

    fn commit_file(
        runner: &ProcessRunner,
        dir: &Path,
        rel: &str,
        content: &str,
        message: &str,
    ) -> String {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&path, content).expect("write file");
        git_run(runner, dir, ["add", rel]);
        git_run(runner, dir, ["commit", "-m", message]);
        git_run(runner, dir, ["rev-parse", "HEAD"])
    }

    fn install_editor_trap(runner: &ProcessRunner, repo_dir: &Path, marker_path: &Path) {
        let script_path = repo_dir.join(".git").join("editor-trap.sh");
        let script = format!("#!/bin/sh\ntouch '{}'\nexit 1\n", marker_path.display());
        fs::write(&script_path, script).expect("write editor trap");
        let mut perms = fs::metadata(&script_path).expect("stat").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script_path, perms).expect("chmod");
        git_run(
            runner,
            repo_dir,
            ["config", "core.editor", &script_path.to_string_lossy()],
        );
        git_run(
            runner,
            repo_dir,
            ["config", "sequence.editor", &script_path.to_string_lossy()],
        );
    }

    fn log_messages_reverse(runner: &ProcessRunner, dir: &Path, base_oid: &str) -> Vec<String> {
        let range = format!("{base_oid}..HEAD");
        let output = runner
            .run_git(
                dir,
                GitRunMode::Read,
                ["log", "--reverse", "--format=%B%x1e", &range, "--"],
            )
            .expect("log messages");
        String::from_utf8_lossy(&output.stdout)
            .split('\u{1e}')
            .map(|chunk| chunk.trim_start_matches('\n').trim_end_matches('\n'))
            .filter(|chunk| !chunk.is_empty())
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn unit_validates_first_entry_and_builds_todo_and_message_map() {
        let c1 = "1".repeat(40);
        let c2 = "2".repeat(40);
        let c3 = "3".repeat(40);
        let c4 = "4".repeat(40);
        let expected = vec![c1.clone(), c2.clone(), c3.clone(), c4.clone()];
        let orig = BTreeMap::from([
            (c1.clone(), "Orig C1".to_owned()),
            (c2.clone(), "Orig C2".to_owned()),
            (c3.clone(), "Orig C3".to_owned()),
            (c4.clone(), "Orig C4".to_owned()),
        ]);

        // First entry squash/fixup is refused (AC-088).
        let bad_first = validate_and_build_messages(
            &expected,
            &orig,
            &[
                InteractiveRebaseEntry {
                    oid: c1.clone(),
                    action: InteractiveRebaseAction::Squash,
                    message: Some("x".to_owned()),
                },
                InteractiveRebaseEntry {
                    oid: c2.clone(),
                    action: InteractiveRebaseAction::Pick,
                    message: None,
                },
                InteractiveRebaseEntry {
                    oid: c3.clone(),
                    action: InteractiveRebaseAction::Pick,
                    message: None,
                },
                InteractiveRebaseEntry {
                    oid: c4.clone(),
                    action: InteractiveRebaseAction::Pick,
                    message: None,
                },
            ],
        )
        .expect_err("first squash must fail");
        assert!(bad_first.message.contains("first commit"));

        // Drop followed by fixup has no earlier kept commit.
        let bad_drop_fixup = validate_and_build_messages(
            &expected,
            &orig,
            &[
                InteractiveRebaseEntry {
                    oid: c1.clone(),
                    action: InteractiveRebaseAction::Drop,
                    message: None,
                },
                InteractiveRebaseEntry {
                    oid: c2.clone(),
                    action: InteractiveRebaseAction::Fixup,
                    message: None,
                },
                InteractiveRebaseEntry {
                    oid: c3.clone(),
                    action: InteractiveRebaseAction::Pick,
                    message: None,
                },
                InteractiveRebaseEntry {
                    oid: c4.clone(),
                    action: InteractiveRebaseAction::Pick,
                    message: None,
                },
            ],
        )
        .expect_err("drop then fixup must fail");
        assert!(bad_drop_fixup.message.contains("dropped"));

        // Valid mix: reword c1, squash c2, fixup c3 (trailing fixup maps to squash msg), drop c4.
        let entries = vec![
            InteractiveRebaseEntry {
                oid: c1.clone(),
                action: InteractiveRebaseAction::Reword,
                message: Some("New C1".to_owned()),
            },
            InteractiveRebaseEntry {
                oid: c2.clone(),
                action: InteractiveRebaseAction::Squash,
                message: Some("Combined 1+2".to_owned()),
            },
            InteractiveRebaseEntry {
                oid: c3.clone(),
                action: InteractiveRebaseAction::Fixup,
                message: None,
            },
            InteractiveRebaseEntry {
                oid: c4.clone(),
                action: InteractiveRebaseAction::Drop,
                message: None,
            },
        ];
        let map = validate_and_build_messages(&expected, &orig, &entries).expect("valid plan");
        assert_eq!(map.get(&c1).map(String::as_str), Some("New C1\n"));
        assert_eq!(map.get(&c2).map(String::as_str), Some("Combined 1+2\n"));
        assert_eq!(map.get(&c3).map(String::as_str), Some("Combined 1+2\n"));
        assert!(!map.contains_key(&c4));

        let todo = render_interactive_rebase_todo(&entries);
        assert_eq!(
            todo,
            format!("reword {c1}\nsquash {c2}\nfixup {c3}\ndrop {c4}\n")
        );
    }

    #[test]
    fn integration_executes_reorder_reword_squash_fixup_and_drop_without_editor() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        // Include spaces and single quote in path to verify zero shell interpolation issues.
        let repo_dir = temp.path().join("my 'interactive' repo");
        init_repo(&runner, &repo_dir);

        let base = commit_file(&runner, &repo_dir, "base.txt", "base\n", "base commit");
        let c1 = commit_file(
            &runner,
            &repo_dir,
            "one.txt",
            "one\n",
            "first commit\n\nfirst body",
        );
        let c2 = commit_file(&runner, &repo_dir, "two.txt", "two\n", "second commit");
        let c3 = commit_file(&runner, &repo_dir, "three.txt", "three\n", "third commit");
        let c4 = commit_file(&runner, &repo_dir, "four.txt", "four\n", "fourth commit");
        let c5 = commit_file(&runner, &repo_dir, "five.txt", "five\n", "fifth commit");

        let editor_marker = temp.path().join("editor-ran");
        install_editor_trap(&runner, &repo_dir, &editor_marker);

        let plan = inspect_interactive_rebase(
            &runner,
            &repo_dir,
            &InspectInteractiveRebaseArgs {
                base_commit: &base,
                expected_head_ref: "refs/heads/main",
                expected_head_oid: &c5,
            },
        )
        .expect("inspect succeeds");
        assert_eq!(plan.commits.len(), 5);
        assert_eq!(plan.commits[0].oid, c1);
        assert_eq!(plan.commits[0].message, "first commit\n\nfirst body");
        assert_eq!(plan.commits[4].oid, c5);
        assert_eq!(plan.upstream_commit_count, 0);

        // Reorder c5 first as reword, drop c4, pick c1, squash c2 with edited msg, fixup c3.
        let entries = vec![
            InteractiveRebaseEntry {
                oid: c5.clone(),
                action: InteractiveRebaseAction::Reword,
                message: Some("Reworded fifth\n\nWith extra detail".to_owned()),
            },
            InteractiveRebaseEntry {
                oid: c4.clone(),
                action: InteractiveRebaseAction::Drop,
                message: None,
            },
            InteractiveRebaseEntry {
                oid: c1.clone(),
                action: InteractiveRebaseAction::Pick,
                message: None,
            },
            InteractiveRebaseEntry {
                oid: c2.clone(),
                action: InteractiveRebaseAction::Squash,
                message: Some("Squashed one + two + three\n\nEdited combined message".to_owned()),
            },
            InteractiveRebaseEntry {
                oid: c3.clone(),
                action: InteractiveRebaseAction::Fixup,
                message: None,
            },
        ];

        let result = start_interactive_rebase(
            &runner,
            &repo_dir,
            &StartInteractiveRebaseArgs {
                base_oid: &base,
                expected_branch_ref: "refs/heads/main",
                expected_head_oid: &c5,
                expected_upstream_commit_count: 0,
                entries: &entries,
            },
        )
        .expect("interactive rebase succeeds");

        assert_eq!(result.outcome, OperationActionOutcome::Completed);
        assert!(!editor_marker.exists(), "external editor must never open");

        let messages = log_messages_reverse(&runner, &repo_dir, &base);
        assert_eq!(
            messages,
            vec![
                "Reworded fifth\n\nWith extra detail".to_owned(),
                "Squashed one + two + three\n\nEdited combined message".to_owned(),
            ]
        );
        assert!(repo_dir.join("five.txt").exists());
        assert!(repo_dir.join("one.txt").exists());
        assert!(repo_dir.join("two.txt").exists());
        assert!(repo_dir.join("three.txt").exists());
        assert!(
            !repo_dir.join("four.txt").exists(),
            "dropped c4 file must be gone"
        );
    }

    #[test]
    fn integration_refuses_range_containing_merge_commit_and_detects_upstream() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let remote_dir = temp.path().join("origin.git");
        let repo_dir = temp.path().join("repo");
        fs::create_dir_all(&remote_dir).expect("remote dir");
        git_run(&runner, &remote_dir, ["init", "--bare"]);

        init_repo(&runner, &repo_dir);
        let base = commit_file(&runner, &repo_dir, "base.txt", "base\n", "base");
        git_run(&runner, &repo_dir, ["switch", "-c", "side"]);
        let _side = commit_file(&runner, &repo_dir, "side.txt", "side\n", "side");
        git_run(&runner, &repo_dir, ["switch", "main"]);
        let _main1 = commit_file(&runner, &repo_dir, "m1.txt", "m1\n", "main 1");
        git_run(
            &runner,
            &repo_dir,
            ["merge", "--no-ff", "side", "-m", "merge side"],
        );
        let head_after_merge = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        let err = inspect_interactive_rebase(
            &runner,
            &repo_dir,
            &InspectInteractiveRebaseArgs {
                base_commit: &base,
                expected_head_ref: "refs/heads/main",
                expected_head_oid: &head_after_merge,
            },
        )
        .expect_err("range with merge commit must be refused (AC-060)");
        assert!(err.message.contains("merge commit"));

        // Linear commits after the merge commit are allowed and report upstream count (AC-061).
        let after1 = commit_file(&runner, &repo_dir, "a1.txt", "a1\n", "after 1");
        git_run(
            &runner,
            &repo_dir,
            ["remote", "add", "origin", &remote_dir.to_string_lossy()],
        );
        git_run(&runner, &repo_dir, ["push", "-u", "origin", "main"]);
        let after2 = commit_file(&runner, &repo_dir, "a2.txt", "a2\n", "after 2");

        let plan = inspect_interactive_rebase(
            &runner,
            &repo_dir,
            &InspectInteractiveRebaseArgs {
                base_commit: &head_after_merge,
                expected_head_ref: "refs/heads/main",
                expected_head_oid: &after2,
            },
        )
        .expect("linear range after merge succeeds");
        assert_eq!(plan.commits.len(), 2);
        assert_eq!(plan.commits[0].oid, after1);
        assert_eq!(plan.commits[1].oid, after2);
        assert_eq!(plan.upstream.as_deref(), Some("origin/main"));
        assert_eq!(plan.upstream_commit_count, 1);
    }

    #[test]
    fn integration_conflict_in_middle_and_on_reword_and_squash_keeps_messages_on_continue() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let base = commit_file(&runner, &repo_dir, "shared.txt", "line 0\n", "base");
        let c1 = commit_file(&runner, &repo_dir, "shared.txt", "line 1\n", "commit one");
        let c2 = commit_file(&runner, &repo_dir, "shared.txt", "line 2\n", "commit two");
        let c3 = commit_file(&runner, &repo_dir, "shared.txt", "line 3\n", "commit three");

        let editor_marker = temp.path().join("editor-ran");
        install_editor_trap(&runner, &repo_dir, &editor_marker);

        // 1. Conflict on a reword entry (reordering c2 before c1 causes conflict on c2)
        //    followed by a pick (c1, which also conflicts) and a squash (c3, conflicts too):
        //    Continue must keep the reword message on c2, the original message on c1 (until squashed),
        //    and the edited squash message on the combined c1+c3 commit (AC-078)!
        let entries = vec![
            InteractiveRebaseEntry {
                oid: c2.clone(),
                action: InteractiveRebaseAction::Reword,
                message: Some("Reworded second after conflict".to_owned()),
            },
            InteractiveRebaseEntry {
                oid: c1.clone(),
                action: InteractiveRebaseAction::Pick,
                message: None,
            },
            InteractiveRebaseEntry {
                oid: c3.clone(),
                action: InteractiveRebaseAction::Squash,
                message: Some("Combined one and three after conflict".to_owned()),
            },
        ];

        let started = start_interactive_rebase(
            &runner,
            &repo_dir,
            &StartInteractiveRebaseArgs {
                base_oid: &base,
                expected_branch_ref: "refs/heads/main",
                expected_head_oid: &c3,
                expected_upstream_commit_count: 0,
                entries: &entries,
            },
        )
        .expect("start stops on reword c2 conflict");
        assert_eq!(
            started.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Rebase,
                conflict_count: 1,
            }
        );

        // Resolve c2 conflict and continue -> hits conflict on pick c1.
        fs::write(repo_dir.join("shared.txt"), "resolved c2\n").expect("resolve c2");
        git_run(&runner, &repo_dir, ["add", "shared.txt"]);
        let cont1 = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("continue after reword c2");
        assert_eq!(
            cont1.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Rebase,
                conflict_count: 1,
            }
        );
        // Verify c2 already committed with its reworded message!
        assert_eq!(
            git_run(&runner, &repo_dir, ["log", "-1", "--format=%s"]),
            "Reworded second after conflict"
        );

        // Resolve pick c1 conflict and continue -> hits conflict on squash c3.
        fs::write(repo_dir.join("shared.txt"), "resolved c1\n").expect("resolve c1");
        git_run(&runner, &repo_dir, ["add", "shared.txt"]);
        let cont2 = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("continue after pick c1");
        assert_eq!(
            cont2.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Rebase,
                conflict_count: 1,
            }
        );
        // Verify c1 kept its original pick message before squash c3 finishes!
        assert_eq!(
            git_run(&runner, &repo_dir, ["log", "-1", "--format=%s"]),
            "commit one"
        );

        // Resolve squash c3 conflict and continue -> completes with edited squash message!
        fs::write(repo_dir.join("shared.txt"), "resolved c3\n").expect("resolve c3");
        git_run(&runner, &repo_dir, ["add", "shared.txt"]);
        let cont3 = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("continue after squash c3");
        assert_eq!(cont3.outcome, OperationActionOutcome::Completed);
        assert!(!editor_marker.exists(), "core.editor must never run");
        assert_eq!(
            read_working_copy_status(&runner, &repo_dir)
                .expect("clean after rebase")
                .operation,
            RepositoryOperation::None
        );
        assert_eq!(
            log_messages_reverse(&runner, &repo_dir, &base),
            vec![
                "Reworded second after conflict".to_owned(),
                "Combined one and three after conflict".to_owned(),
            ]
        );
    }

    #[test]
    fn integration_conflict_in_middle_pick_continues_to_end() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let base = commit_file(&runner, &repo_dir, "f.txt", "v0\n", "base");
        let c1 = commit_file(&runner, &repo_dir, "f.txt", "v1\n", "first");
        let c2 = commit_file(&runner, &repo_dir, "f.txt", "v2\n", "second");
        let c3 = commit_file(&runner, &repo_dir, "other.txt", "ok\n", "third");

        let editor_marker = temp.path().join("editor-ran");
        install_editor_trap(&runner, &repo_dir, &editor_marker);

        // Drop c1 so c2 conflicts in the middle, then c3 applies cleanly after Continue.
        let entries = vec![
            InteractiveRebaseEntry {
                oid: c1.clone(),
                action: InteractiveRebaseAction::Drop,
                message: None,
            },
            InteractiveRebaseEntry {
                oid: c2.clone(),
                action: InteractiveRebaseAction::Pick,
                message: None,
            },
            InteractiveRebaseEntry {
                oid: c3.clone(),
                action: InteractiveRebaseAction::Reword,
                message: Some("Third reworded cleanly".to_owned()),
            },
        ];

        let started = start_interactive_rebase(
            &runner,
            &repo_dir,
            &StartInteractiveRebaseArgs {
                base_oid: &base,
                expected_branch_ref: "refs/heads/main",
                expected_head_oid: &c3,
                expected_upstream_commit_count: 0,
                entries: &entries,
            },
        )
        .expect("start stops on middle conflict");
        assert_eq!(
            started.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Rebase,
                conflict_count: 1,
            }
        );

        fs::write(repo_dir.join("f.txt"), "resolved v2\n").expect("resolve f");
        git_run(&runner, &repo_dir, ["add", "f.txt"]);
        let done = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("continue finishes rebase");
        assert_eq!(done.outcome, OperationActionOutcome::Completed);
        assert!(!editor_marker.exists());
        assert_eq!(
            log_messages_reverse(&runner, &repo_dir, &base),
            vec!["second".to_owned(), "Third reworded cleanly".to_owned()]
        );
    }

    #[test]
    fn integration_protects_untracked_file_that_becomes_ignored_during_replay() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let base = commit_file(
            &runner,
            &repo_dir,
            ".gitignore",
            "secret\n",
            "ignore secret",
        );
        fs::write(repo_dir.join("secret"), "committed secret\n").expect("write secret");
        git_run(&runner, &repo_dir, ["add", "-f", "secret"]);
        git_run(&runner, &repo_dir, ["commit", "-m", "force add secret"]);
        let c1 = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        git_run(&runner, &repo_dir, ["rm", "secret", ".gitignore"]);
        git_run(
            &runner,
            &repo_dir,
            ["commit", "-m", "remove secret and ignore"],
        );
        let c2 = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        // Now `secret` is untracked (not ignored at HEAD) and holds user data.
        fs::write(repo_dir.join("secret"), "precious local work\n").expect("write untracked");

        let err = start_interactive_rebase(
            &runner,
            &repo_dir,
            &StartInteractiveRebaseArgs {
                base_oid: &base,
                expected_branch_ref: "refs/heads/main",
                expected_head_oid: &c2,
                expected_upstream_commit_count: 0,
                entries: &[
                    InteractiveRebaseEntry {
                        oid: c1,
                        action: InteractiveRebaseAction::Reword,
                        message: Some("reworded".to_owned()),
                    },
                    InteractiveRebaseEntry {
                        oid: c2.clone(),
                        action: InteractiveRebaseAction::Pick,
                        message: None,
                    },
                ],
            },
        )
        .expect_err("must refuse overwriting untracked file that becomes ignored");
        assert!(err.message.contains("untracked file `secret`"));
        assert_eq!(
            fs::read_to_string(repo_dir.join("secret")).expect("secret preserved"),
            "precious local work\n"
        );
    }

    #[test]
    fn integration_preserves_hash_prefixed_lines_in_reword_and_squash_messages() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let base = commit_file(&runner, &repo_dir, "f.txt", "0\n", "base");
        let c1 = commit_file(&runner, &repo_dir, "f.txt", "1\n", "one");
        let c2 = commit_file(&runner, &repo_dir, "f.txt", "2\n", "two");
        let c3 = commit_file(&runner, &repo_dir, "g.txt", "3\n", "three");

        let started = start_interactive_rebase(
            &runner,
            &repo_dir,
            &StartInteractiveRebaseArgs {
                base_oid: &base,
                expected_branch_ref: "refs/heads/main",
                expected_head_oid: &c3,
                expected_upstream_commit_count: 0,
                entries: &[
                    InteractiveRebaseEntry {
                        oid: c2,
                        action: InteractiveRebaseAction::Reword,
                        message: Some("#123 fix something\n\n# details".to_owned()),
                    },
                    InteractiveRebaseEntry {
                        oid: c1,
                        action: InteractiveRebaseAction::Pick,
                        message: None,
                    },
                    InteractiveRebaseEntry {
                        oid: c3.clone(),
                        action: InteractiveRebaseAction::Squash,
                        message: Some("#456 combined".to_owned()),
                    },
                ],
            },
        )
        .expect("start stops on c2 conflict");
        assert_eq!(
            started.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Rebase,
                conflict_count: 1,
            }
        );

        fs::write(repo_dir.join("f.txt"), "resolved 2\n").expect("resolve c2");
        git_run(&runner, &repo_dir, ["add", "f.txt"]);
        let cont1 = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("continue after c2");
        assert_eq!(
            cont1.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Rebase,
                conflict_count: 1,
            }
        );

        fs::write(repo_dir.join("f.txt"), "resolved 1\n").expect("resolve c1");
        git_run(&runner, &repo_dir, ["add", "f.txt"]);
        let done = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("continue finishes rebase");
        assert_eq!(done.outcome, OperationActionOutcome::Completed);

        assert_eq!(
            log_messages_reverse(&runner, &repo_dir, &base),
            vec![
                "#123 fix something\n\n# details".to_owned(),
                "#456 combined".to_owned(),
            ]
        );
    }

    #[test]
    fn integration_refuses_skip_or_empty_continue_that_would_amend_base_commit() {
        use crate::git::operations::{abort_operation, skip_operation};

        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let base = commit_file(&runner, &repo_dir, "f.txt", "base\n", "base commit");
        let c1 = commit_file(&runner, &repo_dir, "f.txt", "c1\n", "first");
        let c2 = commit_file(&runner, &repo_dir, "f.txt", "c2\n", "second");
        let c3 = commit_file(&runner, &repo_dir, "g.txt", "c3\n", "third");

        // drop c1, pick c2 (conflicts!), squash c3 -> if c2 is resolved empty,
        // skipping or continuing would let squash c3 amend `base` outside the range.
        let started = start_interactive_rebase(
            &runner,
            &repo_dir,
            &StartInteractiveRebaseArgs {
                base_oid: &base,
                expected_branch_ref: "refs/heads/main",
                expected_head_oid: &c3,
                expected_upstream_commit_count: 0,
                entries: &[
                    InteractiveRebaseEntry {
                        oid: c1,
                        action: InteractiveRebaseAction::Drop,
                        message: None,
                    },
                    InteractiveRebaseEntry {
                        oid: c2.clone(),
                        action: InteractiveRebaseAction::Pick,
                        message: None,
                    },
                    InteractiveRebaseEntry {
                        oid: c3.clone(),
                        action: InteractiveRebaseAction::Squash,
                        message: Some("combined".to_owned()),
                    },
                ],
            },
        )
        .expect("start stops on c2 conflict");
        assert_eq!(
            started.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Rebase,
                conflict_count: 1,
            }
        );

        // Resolve c2 to match base -> staged diff is empty!
        fs::write(repo_dir.join("f.txt"), "base\n").expect("resolve empty");
        git_run(&runner, &repo_dir, ["add", "f.txt"]);

        let cont_err =
            continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
                .expect_err("empty continue must refuse rewriting base");
        assert!(cont_err.message.contains("base commit"));

        let skip_err = skip_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect_err("skip must refuse rewriting base");
        assert!(skip_err.message.contains("base commit"));

        // Base commit is completely untouched, and abort restores the original branch cleanly.
        assert_eq!(git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]), base);
        let aborted = abort_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("abort succeeds");
        assert_eq!(aborted.outcome, OperationActionOutcome::Completed);
        assert_eq!(git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]), c3);
    }

    #[test]
    fn integration_preserves_pick_message_under_commit_verbose_and_comment_char_auto() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);
        git_run(&runner, &repo_dir, ["config", "commit.verbose", "true"]);
        git_run(&runner, &repo_dir, ["config", "core.commentChar", "auto"]);

        let base = commit_file(&runner, &repo_dir, "f.txt", "0\n", "base");
        let c1 = commit_file(&runner, &repo_dir, "f.txt", "1\n", "#123 pick subject");
        let c2 = commit_file(&runner, &repo_dir, "f.txt", "2\n", "second");

        // Reorder c2 before c1 so both conflict; pick c1 must keep `#123 pick subject`
        // verbatim with zero diff lines or comment-char corruption!
        let started = start_interactive_rebase(
            &runner,
            &repo_dir,
            &StartInteractiveRebaseArgs {
                base_oid: &base,
                expected_branch_ref: "refs/heads/main",
                expected_head_oid: &c2,
                expected_upstream_commit_count: 0,
                entries: &[
                    InteractiveRebaseEntry {
                        oid: c2.clone(),
                        action: InteractiveRebaseAction::Pick,
                        message: None,
                    },
                    InteractiveRebaseEntry {
                        oid: c1,
                        action: InteractiveRebaseAction::Pick,
                        message: None,
                    },
                ],
            },
        )
        .expect("start stops on c2 conflict");
        assert_eq!(
            started.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Rebase,
                conflict_count: 1,
            }
        );
        fs::write(repo_dir.join("f.txt"), "resolved 2\n").expect("resolve c2");
        git_run(&runner, &repo_dir, ["add", "f.txt"]);
        let _ = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("continue to c1 conflict");

        fs::write(repo_dir.join("f.txt"), "resolved 1\n").expect("resolve c1");
        git_run(&runner, &repo_dir, ["add", "f.txt"]);
        let done = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("continue completes");
        assert_eq!(done.outcome, OperationActionOutcome::Completed);

        assert_eq!(
            log_messages_reverse(&runner, &repo_dir, &base),
            vec!["second".to_owned(), "#123 pick subject".to_owned()]
        );
    }

    #[test]
    fn integration_allows_untracked_file_touched_only_by_dropped_commits_and_protects_nested_repo()
    {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let base = commit_file(&runner, &repo_dir, "base.txt", "base\n", "base");
        let c1 = commit_file(&runner, &repo_dir, "scratch.txt", "v1\n", "add scratch");
        git_run(&runner, &repo_dir, ["rm", "scratch.txt"]);
        git_run(&runner, &repo_dir, ["commit", "-m", "remove scratch"]);
        let c2 = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        // Untracked `scratch.txt` is NOT blocked when both commits touching it are dropped.
        fs::write(repo_dir.join("scratch.txt"), "keep me\n").expect("write scratch");
        let res = start_interactive_rebase(
            &runner,
            &repo_dir,
            &StartInteractiveRebaseArgs {
                base_oid: &base,
                expected_branch_ref: "refs/heads/main",
                expected_head_oid: &c2,
                expected_upstream_commit_count: 0,
                entries: &[
                    InteractiveRebaseEntry {
                        oid: c1,
                        action: InteractiveRebaseAction::Drop,
                        message: None,
                    },
                    InteractiveRebaseEntry {
                        oid: c2.clone(),
                        action: InteractiveRebaseAction::Drop,
                        message: None,
                    },
                ],
            },
        )
        .expect("dropped-only path must not block rebase");
        assert_eq!(res.outcome, OperationActionOutcome::Completed);
        assert_eq!(
            fs::read_to_string(repo_dir.join("scratch.txt")).expect("scratch kept"),
            "keep me\n"
        );

        // Nested untracked git repo (`nested/` with trailing slash) collides with `nested/file`.
        let mut touched = BTreeSet::new();
        touched.insert(b"nested/file".to_vec());
        let nested_dir = repo_dir.join("nested");
        init_repo(&runner, &nested_dir);
        let collided = find_untracked_path_collision(&runner, &repo_dir, &touched)
            .expect("check nested collision");
        assert_eq!(collided.as_deref(), Some("nested"));

        // Unicode case comparison catches `CAFÉ.txt` vs `café.txt` when ignore_case is true.
        assert!(path_bytes_eq(
            "CAFÉ.txt".as_bytes(),
            "café.txt".as_bytes(),
            true
        ));

        // NUL-framed commit parser preserves literal 0x1e and 0x1f control bytes.
        let mut raw = Vec::new();
        raw.extend_from_slice("a".repeat(40).as_bytes());
        raw.push(0);
        raw.extend_from_slice(b"sub\x1fject");
        raw.push(0);
        raw.extend_from_slice(b"au\x1fthor");
        raw.push(0);
        raw.extend_from_slice(b"left\x1eright\n");
        raw.push(0);
        let parsed = parse_interactive_rebase_commits(&raw);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].subject, "sub\u{1f}ject");
        assert_eq!(parsed[0].author_name, "au\u{1f}thor");
        assert_eq!(parsed[0].message, "left\u{1e}right");
    }

    #[test]
    fn integration_protects_earlier_anchor_and_rechecks_ignored_collisions_on_resume() {
        use crate::git::operations::skip_operation;

        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let base = commit_file(&runner, &repo_dir, ".gitignore", "later.txt\n", "base");
        let c1 = commit_file(&runner, &repo_dir, "f.txt", "v1\n", "commit A");
        let c2 = commit_file(&runner, &repo_dir, "f.txt", "v2\n", "commit B");
        fs::write(repo_dir.join("later.txt"), "committed later\n").expect("write later");
        git_run(&runner, &repo_dir, ["add", "-f", "later.txt"]);
        git_run(&runner, &repo_dir, ["commit", "-m", "commit C"]);
        let c3 = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        let started = start_interactive_rebase(
            &runner,
            &repo_dir,
            &StartInteractiveRebaseArgs {
                base_oid: &base,
                expected_branch_ref: "refs/heads/main",
                expected_head_oid: &c3,
                expected_upstream_commit_count: 0,
                entries: &[
                    InteractiveRebaseEntry {
                        oid: c2,
                        action: InteractiveRebaseAction::Pick,
                        message: None,
                    },
                    InteractiveRebaseEntry {
                        oid: c1,
                        action: InteractiveRebaseAction::Pick,
                        message: None,
                    },
                    InteractiveRebaseEntry {
                        oid: c3.clone(),
                        action: InteractiveRebaseAction::Squash,
                        message: Some("B+C combined".to_owned()),
                    },
                ],
            },
        )
        .expect("start stops on c2 conflict");
        assert!(matches!(
            started.outcome,
            OperationActionOutcome::StoppedWithConflicts { .. }
        ));
        fs::write(repo_dir.join("f.txt"), "resolved c2\n").expect("resolve c2");
        git_run(&runner, &repo_dir, ["add", "f.txt"]);
        let _ = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("continue to c1 conflict");

        // Resolve c1 empty (matching c2) -> HEAD != onto, yet empty Continue and Skip must refuse!
        fs::write(repo_dir.join("f.txt"), "resolved c2\n").expect("resolve c1 empty");
        git_run(&runner, &repo_dir, ["add", "f.txt"]);
        assert!(
            continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
                .expect_err("refuse empty continue into earlier commit")
                .message
                .contains("earlier commit")
        );
        assert!(
            skip_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
                .expect_err("refuse skip into earlier commit")
                .message
                .contains("earlier commit")
        );

        // Stage real resolution for c1, create ignored `later.txt` -> Continue refuses and preserves file!
        fs::write(repo_dir.join("f.txt"), "resolved c1\n").expect("resolve c1");
        git_run(&runner, &repo_dir, ["add", "f.txt"]);
        fs::write(repo_dir.join("later.txt"), "precious\n").expect("write later.txt");
        assert!(
            continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
                .expect_err("refuse overwriting ignored file created during stop")
                .message
                .contains("later.txt")
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("later.txt")).expect("later.txt preserved"),
            "precious\n"
        );

        fs::remove_file(repo_dir.join("later.txt")).expect("remove local later.txt");
        let done = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("continue completes after moving colliding file");
        assert_eq!(done.outcome, OperationActionOutcome::Completed);
    }
}
