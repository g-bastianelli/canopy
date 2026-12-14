use std::collections::{BTreeSet, HashMap};
use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass};
use crate::git::history::{is_valid_commit_oid, run_stash_log_allowing_missing};
use crate::git::refs::has_stash_ref;
use crate::git::runner::{GitRunMode, ProcessOutput, ProcessRunner};
use crate::git::stash_apply::{StashApplyState, hold_stash_apply, read_unmerged_conflicts};
use crate::git::status::{RepositoryOperation, WorkingCopyChangeType, read_working_copy_status};

const STASH_LOG_FORMAT: &str = "--format=tformat:%H%x00%P%x00%at%x00%gd%x00%gs%x00%s";
const FIELDS_PER_STASH: usize = 6;
const MAX_LITERAL_PATHSPECS: usize = 400;

static STASH_COMMON_DIR_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();

/// One stash entry read from `refs/stash` (AC-026).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StashEntry {
    pub hash: String,
    pub base_commit: String,
    pub message: String,
    #[ts(type = "number")]
    pub timestamp: i64,
    pub selector: Option<String>,
}

/// Outcome of creating a stash from the working copy (AC-027).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CreateStashResult {
    #[serde(rename_all = "camelCase")]
    Created {
        stash: StashEntry,
    },
    NothingToStash,
}

/// Outcome of applying or popping a stash onto the working copy (AC-028, AC-081).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ApplyStashResult {
    #[serde(rename_all = "camelCase")]
    Applied { hash: String, dropped: bool },
    #[serde(rename_all = "camelCase")]
    RefusedDirtyWorkingCopy {
        changed_file_count: u32,
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    NotFound { hash: String },
    /// The apply stopped with conflicts; the stash is kept, even for a pop (AC-029).
    #[serde(rename_all = "camelCase")]
    Conflicted {
        hash: String,
        message: String,
        conflict_count: u32,
    },
}

/// Outcome of dropping a stash after confirmation (AC-030).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DropStashResult {
    #[serde(rename_all = "camelCase")]
    Dropped { hash: String, message: String },
    #[serde(rename_all = "camelCase")]
    NotFound { hash: String },
}

fn normalize_stash_selector(raw_gd: &str) -> Option<String> {
    let trimmed = raw_gd.trim();
    let without_prefix = trimmed
        .strip_prefix("refs/stash@{")
        .or_else(|| trimmed.strip_prefix("stash@{"))?;
    let index = without_prefix.strip_suffix('}')?;
    if index.is_empty() || !index.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(format!("refs/stash@{{{index}}}"))
}

fn pick_stash_message(hash: &str, raw_gs: &[u8], raw_subject: &[u8]) -> String {
    let gs = String::from_utf8_lossy(raw_gs).trim().to_owned();
    if !gs.is_empty() {
        return gs;
    }
    let subject = String::from_utf8_lossy(raw_subject).trim().to_owned();
    if !subject.is_empty() {
        return subject;
    }
    let short_len = hash.len().min(7);
    format!("Stash {}", &hash[..short_len])
}

pub(crate) fn parse_stash_list_z(bytes: &[u8]) -> Result<Vec<StashEntry>, CommandError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let trimmed = bytes.strip_suffix(b"\0").unwrap_or(bytes);
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let fields: Vec<&[u8]> = trimmed.split(|&byte| byte == b'\0').collect();
    if !fields.len().is_multiple_of(FIELDS_PER_STASH) {
        return Err(CommandError::internal(format!(
            "Unexpected git stash log field count: {} (expected multiple of {FIELDS_PER_STASH}).",
            fields.len()
        )));
    }

    let mut stashes = Vec::with_capacity(fields.len() / FIELDS_PER_STASH);
    for chunk in fields.as_chunks::<FIELDS_PER_STASH>().0 {
        let hash = String::from_utf8_lossy(chunk[0]).trim().to_owned();
        if !is_valid_commit_oid(&hash) {
            return Err(CommandError::internal(format!(
                "Encountered stash record with invalid hash `{hash}`."
            )));
        }

        let parents_text = String::from_utf8_lossy(chunk[1]);
        let Some(base_commit) = parents_text
            .split_ascii_whitespace()
            .next()
            .filter(|oid| is_valid_commit_oid(oid))
            .map(str::to_owned)
        else {
            return Err(CommandError::internal(format!(
                "Stash `{hash}` is missing a valid base commit parent."
            )));
        };

        let timestamp_raw = String::from_utf8_lossy(chunk[2]);
        let timestamp = timestamp_raw.trim().parse::<i64>().map_err(|error| {
            CommandError::internal(format!(
                "Invalid stash timestamp `{}` for `{hash}`: {error}",
                timestamp_raw.trim()
            ))
        })?;

        let raw_gd = String::from_utf8_lossy(chunk[3]);
        let selector = normalize_stash_selector(&raw_gd);
        let message = pick_stash_message(&hash, chunk[4], chunk[5]);

        stashes.push(StashEntry {
            hash,
            base_commit,
            message,
            timestamp,
            selector,
        });
    }

    Ok(stashes)
}

pub(crate) fn read_stashes(
    runner: &ProcessRunner,
    repo_path: &Path,
    has_stash: bool,
) -> Result<Vec<StashEntry>, CommandError> {
    if !has_stash {
        return Ok(Vec::new());
    }

    let Some(reflog_stdout) = run_stash_log_allowing_missing(
        runner,
        repo_path,
        [
            "log",
            "-g",
            "-z",
            "--no-show-signature",
            "--encoding=UTF-8",
            STASH_LOG_FORMAT,
            "refs/stash",
            "--",
        ],
    )?
    else {
        return Ok(Vec::new());
    };

    let reflog_stashes = parse_stash_list_z(&reflog_stdout)?;
    if !reflog_stashes.is_empty() {
        return Ok(reflog_stashes);
    }

    // Fallback when `refs/stash` exists without an accompanying reflog file.
    let Some(tip_stdout) = run_stash_log_allowing_missing(
        runner,
        repo_path,
        [
            "log",
            "-n",
            "1",
            "-z",
            "--no-show-signature",
            "--encoding=UTF-8",
            STASH_LOG_FORMAT,
            "refs/stash",
            "--",
        ],
    )?
    else {
        return Ok(Vec::new());
    };

    parse_stash_list_z(&tip_stdout)
}

fn resolve_stash_lock(runner: &ProcessRunner, repo_path: &Path) -> Arc<Mutex<()>> {
    let key = runner
        .run_git(
            repo_path,
            GitRunMode::Read,
            ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )
        .ok()
        .map(|output| PathBuf::from(String::from_utf8_lossy(&output.stdout).trim()))
        .and_then(|path| fs::canonicalize(&path).ok().or(Some(path)))
        .unwrap_or_else(|| fs::canonicalize(repo_path).unwrap_or_else(|_| repo_path.to_path_buf()));

    let map = STASH_COMMON_DIR_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(PoisonError::into_inner);
    Arc::clone(guard.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
}

fn trim_trailing_slashes(path: &[u8]) -> &[u8] {
    let mut end = path.len();
    while end > 0 && path[end - 1] == b'/' {
        end -= 1;
    }
    &path[..end]
}

fn path_bytes_eq(a: &[u8], b: &[u8], ignore_case: bool) -> bool {
    if !ignore_case {
        return a == b;
    }
    match (std::str::from_utf8(a), std::str::from_utf8(b)) {
        (Ok(a_str), Ok(b_str)) => a_str.to_lowercase() == b_str.to_lowercase(),
        _ => a.eq_ignore_ascii_case(b),
    }
}

fn has_path_prefix(path: &[u8], prefix: &[u8], ignore_case: bool) -> bool {
    let prefix_len = prefix.len();
    if path.len() <= prefix_len || path[prefix_len] != b'/' {
        return false;
    }
    path_bytes_eq(&path[..prefix_len], prefix, ignore_case)
}

fn ignored_file_collides_with_targets(
    ignored_file: &[u8],
    target_paths: &[Vec<u8>],
    ignore_case: bool,
) -> bool {
    target_paths.iter().any(|target| {
        let target = trim_trailing_slashes(target);
        !target.is_empty()
            && (path_bytes_eq(ignored_file, target, ignore_case)
                || has_path_prefix(ignored_file, target, ignore_case)
                || has_path_prefix(target, ignored_file, ignore_case))
    })
}

fn is_repo_ignore_case(runner: &ProcessRunner, repo_path: &Path) -> bool {
    runner
        .run_git(
            repo_path,
            GitRunMode::Read,
            ["config", "--bool", "--get", "core.ignorecase"],
        )
        .is_ok_and(|output| String::from_utf8_lossy(&output.stdout).trim() == "true")
}

fn find_ignored_collision_inside_dir(
    runner: &ProcessRunner,
    repo_path: &Path,
    raw_dir_with_slash: &[u8],
    target_paths: &[Vec<u8>],
    ignore_case: bool,
) -> Result<Option<String>, CommandError> {
    let args: [std::ffi::OsString; 8] = [
        "--literal-pathspecs".into(),
        "ls-files".into(),
        "--others".into(),
        "--ignored".into(),
        "--exclude-standard".into(),
        "-z".into(),
        "--".into(),
        OsStr::from_bytes(raw_dir_with_slash).to_os_string(),
    ];
    let output = runner.run_git(repo_path, GitRunMode::Read, &args)?;
    for raw_file in output.stdout.split(|&byte| byte == b'\0') {
        let file = trim_trailing_slashes(raw_file);
        if file.is_empty() {
            continue;
        }
        if ignored_file_collides_with_targets(file, target_paths, ignore_case) {
            return Ok(Some(String::from_utf8_lossy(file).into_owned()));
        }
    }
    Ok(None)
}

fn collect_pathspecs_with_ancestors(paths: &[Vec<u8>]) -> Vec<Vec<u8>> {
    let mut specs = BTreeSet::new();
    for path in paths {
        let mut slice = trim_trailing_slashes(path);
        while !slice.is_empty() {
            specs.insert(slice.to_vec());
            let Some(slash_idx) = slice.iter().rposition(|&byte| byte == b'/') else {
                break;
            };
            slice = &slice[..slash_idx];
        }
    }
    specs.into_iter().collect()
}

fn parse_nul_path_list(bytes: &[u8], out: &mut BTreeSet<Vec<u8>>) {
    for slice in bytes.split(|&byte| byte == b'\0') {
        let trimmed = trim_trailing_slashes(slice);
        if !trimmed.is_empty() {
            out.insert(trimmed.to_vec());
        }
    }
}

pub(crate) fn find_ignored_path_collision(
    runner: &ProcessRunner,
    repo_path: &Path,
    target_paths: &[Vec<u8>],
) -> Result<Option<String>, CommandError> {
    if target_paths.is_empty() {
        return Ok(None);
    }

    let ignore_case = is_repo_ignore_case(runner, repo_path);
    let pathspecs = collect_pathspecs_with_ancestors(target_paths);
    let mut args: Vec<std::ffi::OsString> = vec![
        "--literal-pathspecs".into(),
        "ls-files".into(),
        "--others".into(),
        "--ignored".into(),
        "--exclude-standard".into(),
        "--directory".into(),
        "-z".into(),
    ];
    // On case-insensitive volumes, literal pathspecs skip case-folded directories (e.g. TRACKED/ for tracked).
    if !ignore_case && !pathspecs.is_empty() && pathspecs.len() <= MAX_LITERAL_PATHSPECS {
        args.push("--".into());
        for spec in &pathspecs {
            args.push(OsStr::from_bytes(spec).to_os_string());
        }
    }

    let output = runner.run_git(repo_path, GitRunMode::Read, &args)?;
    for raw_ignored in output.stdout.split(|&byte| byte == b'\0') {
        let ignored = trim_trailing_slashes(raw_ignored);
        if ignored.is_empty() {
            continue;
        }
        let is_dir = raw_ignored.ends_with(b"/");
        if !is_dir {
            if ignored_file_collides_with_targets(ignored, target_paths, ignore_case) {
                return Ok(Some(String::from_utf8_lossy(ignored).into_owned()));
            }
            continue;
        }

        let dir_replaced_by_target = target_paths.iter().any(|target| {
            let target = trim_trailing_slashes(target);
            !target.is_empty()
                && (path_bytes_eq(ignored, target, ignore_case)
                    || has_path_prefix(ignored, target, ignore_case))
        });
        if dir_replaced_by_target {
            return Ok(Some(String::from_utf8_lossy(ignored).into_owned()));
        }

        let has_target_inside_dir = target_paths.iter().any(|target| {
            let target = trim_trailing_slashes(target);
            !target.is_empty() && has_path_prefix(target, ignored, ignore_case)
        });
        if has_target_inside_dir
            && let Some(colliding_file) = find_ignored_collision_inside_dir(
                runner,
                repo_path,
                raw_ignored,
                target_paths,
                ignore_case,
            )?
        {
            return Ok(Some(colliding_file));
        }
    }
    Ok(None)
}

struct StashWrittenPaths {
    all: Vec<Vec<u8>>,
    untracked: Vec<Vec<u8>>,
}

fn collect_stash_written_paths(
    runner: &ProcessRunner,
    repo_path: &Path,
    stash_hash: &str,
) -> Result<StashWrittenPaths, CommandError> {
    let parents_out = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["rev-list", "--parents", "-n", "1", stash_hash],
    )?;
    let parents_text = String::from_utf8_lossy(&parents_out.stdout);
    let mut tokens = parents_text.split_ascii_whitespace();
    let _self_oid = tokens.next();
    let Some(base_parent) = tokens.next().filter(|oid| is_valid_commit_oid(oid)) else {
        return Err(CommandError::internal(format!(
            "Stash `{stash_hash}` is missing a valid base commit parent."
        )));
    };
    let index_parent = tokens.next().filter(|oid| is_valid_commit_oid(oid));
    let untracked_parent = tokens.next().filter(|oid| is_valid_commit_oid(oid));

    let mut paths = BTreeSet::new();
    let mut untracked = BTreeSet::new();
    let wt_diff = runner.run_git(
        repo_path,
        GitRunMode::Read,
        [
            "diff-tree",
            "-r",
            "--no-renames",
            "--no-commit-id",
            "--name-only",
            "-z",
            base_parent,
            stash_hash,
        ],
    )?;
    parse_nul_path_list(&wt_diff.stdout, &mut paths);

    if let Some(p2) = index_parent {
        let idx_diff = runner.run_git(
            repo_path,
            GitRunMode::Read,
            [
                "diff-tree",
                "-r",
                "--no-renames",
                "--no-commit-id",
                "--name-only",
                "-z",
                base_parent,
                p2,
            ],
        )?;
        parse_nul_path_list(&idx_diff.stdout, &mut paths);
    }

    if let Some(p3) = untracked_parent {
        let untracked_tree = runner.run_git(
            repo_path,
            GitRunMode::Read,
            ["ls-tree", "-r", "--name-only", "-z", p3],
        )?;
        parse_nul_path_list(&untracked_tree.stdout, &mut untracked);
        for path in &untracked {
            paths.insert(path.clone());
        }
    }

    Ok(StashWrittenPaths {
        all: paths.into_iter().collect(),
        untracked: untracked.into_iter().collect(),
    })
}

fn select_target_stash(
    entries: &[StashEntry],
    stash_hash: &str,
    expected_selector: Option<&str>,
    expected_message: Option<&str>,
) -> Result<Option<usize>, CommandError> {
    let hash_matches: Vec<usize> = entries
        .iter()
        .enumerate()
        .filter(|(_, entry)| entry.hash == stash_hash)
        .map(|(index, _)| index)
        .collect();
    if hash_matches.is_empty() {
        return Ok(None);
    }

    let filtered_by_message = match expected_message {
        Some(message) => hash_matches
            .into_iter()
            .filter(|&index| entries[index].message == message)
            .collect(),
        None => hash_matches,
    };
    if filtered_by_message.is_empty() {
        return Ok(None);
    }
    if filtered_by_message.len() == 1 {
        return Ok(filtered_by_message.into_iter().next());
    }

    if let Some(selector) = expected_selector {
        let normalized_expected = normalize_stash_selector(selector);
        let selector_target = normalized_expected.as_deref().unwrap_or(selector);
        let filtered_by_selector: Vec<usize> = filtered_by_message
            .into_iter()
            .filter(|&index| entries[index].selector.as_deref() == Some(selector_target))
            .collect();
        if filtered_by_selector.len() == 1 {
            return Ok(filtered_by_selector.into_iter().next());
        }
    }

    Err(CommandError::internal(
        "Multiple stash entries share this commit hash and message, and the stash list changed before the action ran. Refresh and try again.",
    ))
}

fn count_stashes_by_identity(entries: &[StashEntry]) -> HashMap<(&str, &str), usize> {
    let mut counts = HashMap::new();
    for entry in entries {
        *counts
            .entry((entry.hash.as_str(), entry.message.as_str()))
            .or_insert(0) += 1;
    }
    counts
}

fn verify_dropped_from_reflog(
    before: &[StashEntry],
    after: &[StashEntry],
    target: &StashEntry,
) -> bool {
    if after.len() + 1 != before.len() {
        return false;
    }
    let before_counts = count_stashes_by_identity(before);
    let after_counts = count_stashes_by_identity(after);
    for (key, before_count) in &before_counts {
        let after_count = after_counts.get(key).copied().unwrap_or(0);
        let expected_after = if *key == (target.hash.as_str(), target.message.as_str()) {
            before_count.saturating_sub(1)
        } else {
            *before_count
        };
        if after_count != expected_after {
            return false;
        }
    }
    after_counts
        .keys()
        .all(|key| before_counts.contains_key(key))
}

fn restore_unexpectedly_removed_stashes(
    runner: &ProcessRunner,
    repo_path: &Path,
    before: &[StashEntry],
    after: &[StashEntry],
    intended_target: &StashEntry,
) {
    let after_counts = count_stashes_by_identity(after);
    let mut seen_before: HashMap<(&str, &str), usize> = HashMap::new();
    let mut expected_removed_skipped = 0usize;

    for entry in before {
        let key = (entry.hash.as_str(), entry.message.as_str());
        let nth = seen_before.entry(key).or_insert(0);
        *nth += 1;

        let kept = after_counts.get(&key).copied().unwrap_or(0);
        if *nth <= kept {
            continue;
        }
        if key
            == (
                intended_target.hash.as_str(),
                intended_target.message.as_str(),
            )
            && expected_removed_skipped == 0
        {
            expected_removed_skipped = 1;
            continue;
        }
        let _ = runner.run_git(
            repo_path,
            GitRunMode::Mutation,
            ["stash", "store", "-m", &entry.message, &entry.hash],
        );
    }
}

pub(crate) fn create_stash(
    runner: &ProcessRunner,
    repo_path: &Path,
    message: Option<&str>,
) -> Result<CreateStashResult, CommandError> {
    let common_lock = resolve_stash_lock(runner, repo_path);
    let _common_guard = common_lock.lock().unwrap_or_else(PoisonError::into_inner);

    let status = read_working_copy_status(runner, repo_path)?;
    match status.operation {
        RepositoryOperation::None => {}
        RepositoryOperation::Merge => {
            return Err(CommandError::internal(
                "Cannot stash while a merge is in progress.",
            ));
        }
        RepositoryOperation::Rebase => {
            return Err(CommandError::internal(
                "Cannot stash while a rebase is in progress.",
            ));
        }
        RepositoryOperation::CherryPick => {
            return Err(CommandError::internal(
                "Cannot stash while a cherry-pick is in progress.",
            ));
        }
    }
    if status.entries.is_empty() && status.changed_file_count == 0 {
        return Ok(CreateStashResult::NothingToStash);
    }

    let mut restored_paths = Vec::new();
    for entry in &status.entries {
        if entry.change_type == WorkingCopyChangeType::Untracked {
            let trimmed = trim_trailing_slashes(&entry.path_bytes);
            let is_embedded_repo = entry.path_bytes.ends_with(b"/")
                || (!trimmed.is_empty()
                    && repo_path
                        .join(OsStr::from_bytes(trimmed))
                        .join(".git")
                        .exists());
            if is_embedded_repo {
                return Err(CommandError::internal(format!(
                    "Cannot stash because untracked embedded repository `{}` cannot be stashed.",
                    entry.path
                )));
            }
            continue;
        }
        if !entry.path_bytes.is_empty() {
            restored_paths.push(entry.path_bytes.clone());
        }
        if let Some(old_path) = &entry.old_path_bytes
            && !old_path.is_empty()
        {
            restored_paths.push(old_path.clone());
        }
    }
    if let Some(colliding_ignored) =
        find_ignored_path_collision(runner, repo_path, &restored_paths)?
    {
        return Err(CommandError::internal(format!(
            "Cannot stash because restoring tracked files would overwrite or delete ignored path `{colliding_ignored}`."
        )));
    }

    let had_stash = has_stash_ref(runner, repo_path)?;
    let previous_top_hash = if had_stash {
        read_stashes(runner, repo_path, true)?
            .into_iter()
            .next()
            .map(|entry| entry.hash)
    } else {
        None
    };

    let trimmed_message = message.map(str::trim).filter(|text| !text.is_empty());
    let mut args = vec![
        "stash".to_owned(),
        "push".to_owned(),
        "--include-untracked".to_owned(),
    ];
    if let Some(msg) = trimmed_message {
        args.push(format!("--message={msg}"));
    }
    runner.run_git(repo_path, GitRunMode::Mutation, &args)?;

    let after_status = read_working_copy_status(runner, repo_path)?;
    if !after_status.entries.is_empty() || after_status.changed_file_count > 0 {
        return Err(CommandError::internal(
            "Stashing did not leave the working copy clean because some changes could not be stashed.",
        ));
    }

    let now_has_stash = has_stash_ref(runner, repo_path)?;
    let stashes = read_stashes(runner, repo_path, now_has_stash)?;
    let Some(top) = stashes.into_iter().next() else {
        return Ok(CreateStashResult::NothingToStash);
    };
    if Some(top.hash.as_str()) == previous_top_hash.as_deref() {
        return Ok(CreateStashResult::NothingToStash);
    }

    Ok(CreateStashResult::Created { stash: top })
}

pub(crate) fn apply_stash(
    runner: &ProcessRunner,
    repo_path: &Path,
    stash_hash: &str,
    stash_selector: Option<&str>,
    stash_message: Option<&str>,
) -> Result<ApplyStashResult, CommandError> {
    apply_or_pop_stash(
        runner,
        repo_path,
        stash_hash,
        stash_selector,
        stash_message,
        false,
    )
}

pub(crate) fn pop_stash(
    runner: &ProcessRunner,
    repo_path: &Path,
    stash_hash: &str,
    stash_selector: Option<&str>,
    stash_message: Option<&str>,
) -> Result<ApplyStashResult, CommandError> {
    apply_or_pop_stash(
        runner,
        repo_path,
        stash_hash,
        stash_selector,
        stash_message,
        true,
    )
}

fn handle_apply_stash_failure(
    runner: &ProcessRunner,
    repo_path: &Path,
    stash_hash: &str,
    stash_message: &str,
    stash_paths: StashWrittenPaths,
    output: &ProcessOutput,
) -> Result<ApplyStashResult, CommandError> {
    if let Some(lock_path) = runner.detect_index_lock(repo_path) {
        return Err(CommandError::from_git_failure(
            output.command.clone(),
            output.exit_code,
            &output.stdout,
            &output.stderr,
            FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            },
        ));
    }
    // The working copy was clean, so every entry and conflict comes from this apply.
    let after = read_working_copy_status(runner, repo_path)?;
    let conflict_count = after
        .entries
        .iter()
        .filter(|entry| entry.conflicted)
        .count();
    if conflict_count > 0 {
        let stash_all_set: BTreeSet<&[u8]> = stash_paths.all.iter().map(Vec::as_slice).collect();
        let mut touched: BTreeSet<Vec<u8>> = BTreeSet::new();
        for entry in &after.entries {
            // Record only paths the apply actually changed; skip newly unignored
            // pre-existing files while keeping untracked files restored from the stash.
            if entry.change_type == WorkingCopyChangeType::Untracked {
                if stash_all_set.contains(entry.path_bytes.as_slice()) {
                    touched.insert(entry.path_bytes.clone());
                }
                continue;
            }
            if !entry.path_bytes.is_empty() {
                touched.insert(entry.path_bytes.clone());
            }
            if let Some(old_path) = &entry.old_path_bytes
                && !old_path.is_empty()
            {
                touched.insert(old_path.clone());
            }
        }
        // Include stashed untracked files that Git actually wrote on disk even if
        // HEAD's .gitignore now hides them from `git status`.
        for path in stash_paths.untracked {
            if fs::symlink_metadata(repo_path.join(OsStr::from_bytes(&path))).is_ok() {
                touched.insert(path);
            }
        }
        let head_out = runner.run_git(
            repo_path,
            GitRunMode::Read,
            ["rev-parse", "--verify", "HEAD"],
        )?;
        let head_oid = String::from_utf8_lossy(&head_out.stdout).trim().to_owned();
        let original_conflicts = read_unmerged_conflicts(runner, repo_path)?;
        hold_stash_apply(
            repo_path,
            StashApplyState {
                stash_hash: stash_hash.to_owned(),
                stash_message: stash_message.to_owned(),
            },
            head_oid,
            touched.into_iter().collect(),
            original_conflicts,
        );
        return Ok(ApplyStashResult::Conflicted {
            hash: stash_hash.to_owned(),
            message: stash_message.to_owned(),
            conflict_count: u32::try_from(conflict_count).unwrap_or(u32::MAX),
        });
    }
    Err(CommandError::from_git_failure(
        output.command.clone(),
        output.exit_code,
        &output.stdout,
        &output.stderr,
        FailureClass::Other,
    ))
}

fn apply_or_pop_stash(
    runner: &ProcessRunner,
    repo_path: &Path,
    stash_hash: &str,
    stash_selector: Option<&str>,
    stash_message: Option<&str>,
    drop_after_apply: bool,
) -> Result<ApplyStashResult, CommandError> {
    if !is_valid_commit_oid(stash_hash) {
        return Err(CommandError::internal(format!(
            "Invalid stash commit hash `{stash_hash}`."
        )));
    }

    let common_lock = resolve_stash_lock(runner, repo_path);
    let _common_guard = common_lock.lock().unwrap_or_else(PoisonError::into_inner);

    let status = read_working_copy_status(runner, repo_path)?;
    match status.operation {
        RepositoryOperation::None => {}
        RepositoryOperation::Merge => {
            return Err(CommandError::internal(
                "Cannot apply or pop a stash while a merge is in progress.",
            ));
        }
        RepositoryOperation::Rebase => {
            return Err(CommandError::internal(
                "Cannot apply or pop a stash while a rebase is in progress.",
            ));
        }
        RepositoryOperation::CherryPick => {
            return Err(CommandError::internal(
                "Cannot apply or pop a stash while a cherry-pick is in progress.",
            ));
        }
    }
    if !status.entries.is_empty() || status.changed_file_count > 0 {
        return Ok(ApplyStashResult::RefusedDirtyWorkingCopy {
            changed_file_count: status.changed_file_count,
            reason: "The working copy has uncommitted changes. The working copy must be clean before applying or popping a stash.".to_owned(),
        });
    }

    let has_stash = has_stash_ref(runner, repo_path)?;
    let stashes = read_stashes(runner, repo_path, has_stash)?;
    let Some(target_idx) =
        select_target_stash(&stashes, stash_hash, stash_selector, stash_message)?
    else {
        return Ok(ApplyStashResult::NotFound {
            hash: stash_hash.to_owned(),
        });
    };

    let stash_paths = collect_stash_written_paths(runner, repo_path, stash_hash)?;
    if let Some(colliding_ignored) =
        find_ignored_path_collision(runner, repo_path, &stash_paths.all)?
    {
        return Err(CommandError::internal(format!(
            "Cannot apply stash because it would overwrite ignored path `{colliding_ignored}`."
        )));
    }

    // Restore both staged index and working tree so staged-only changes cannot be lost on pop.
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Mutation,
        ["stash", "apply", "--index", stash_hash],
    )?;
    if !output.success {
        return handle_apply_stash_failure(
            runner,
            repo_path,
            stash_hash,
            &stashes[target_idx].message,
            stash_paths,
            &output,
        );
    }

    if drop_after_apply {
        let target_selector = stashes[target_idx].selector.as_deref();
        let target_message = stashes[target_idx].message.as_str();
        let now_has_stash = has_stash_ref(runner, repo_path)?;
        let refreshed = read_stashes(runner, repo_path, now_has_stash)?;
        if let Some(refreshed_idx) = select_target_stash(
            &refreshed,
            stash_hash,
            target_selector,
            Some(target_message),
        )? {
            drop_resolved_stash(runner, repo_path, &refreshed, refreshed_idx)?;
        }
    }

    Ok(ApplyStashResult::Applied {
        hash: stash_hash.to_owned(),
        dropped: drop_after_apply,
    })
}

pub(crate) fn drop_stash(
    runner: &ProcessRunner,
    repo_path: &Path,
    stash_hash: &str,
    stash_selector: Option<&str>,
    stash_message: Option<&str>,
) -> Result<DropStashResult, CommandError> {
    if !is_valid_commit_oid(stash_hash) {
        return Err(CommandError::internal(format!(
            "Invalid stash commit hash `{stash_hash}`."
        )));
    }

    let common_lock = resolve_stash_lock(runner, repo_path);
    let _common_guard = common_lock.lock().unwrap_or_else(PoisonError::into_inner);

    let has_stash = has_stash_ref(runner, repo_path)?;
    let stashes = read_stashes(runner, repo_path, has_stash)?;
    let Some(target_idx) =
        select_target_stash(&stashes, stash_hash, stash_selector, stash_message)?
    else {
        return Ok(DropStashResult::NotFound {
            hash: stash_hash.to_owned(),
        });
    };

    let target = stashes[target_idx].clone();
    drop_resolved_stash(runner, repo_path, &stashes, target_idx)?;

    Ok(DropStashResult::Dropped {
        hash: target.hash,
        message: target.message,
    })
}

fn drop_resolved_stash(
    runner: &ProcessRunner,
    repo_path: &Path,
    before: &[StashEntry],
    target_idx: usize,
) -> Result<(), CommandError> {
    let target = &before[target_idx];
    let Some(selector) = target.selector.as_deref() else {
        runner.run_git(
            repo_path,
            GitRunMode::Mutation,
            ["update-ref", "-d", "refs/stash", &target.hash],
        )?;
        return Ok(());
    };

    runner.run_git(repo_path, GitRunMode::Mutation, ["stash", "drop", selector])?;

    let now_has_stash = has_stash_ref(runner, repo_path)?;
    let after = read_stashes(runner, repo_path, now_has_stash)?;
    if !verify_dropped_from_reflog(before, &after, target) {
        restore_unexpectedly_removed_stashes(runner, repo_path, before, &after, target);
        return Err(CommandError::internal(
            "The stash list changed concurrently while dropping the stash. Please refresh and try again.",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::ffi::OsStr;
    use std::fs;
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

    #[test]
    fn parses_empty_stash_list_output() {
        assert_eq!(parse_stash_list_z(b"").expect("empty"), Vec::new());
        assert_eq!(parse_stash_list_z(b"\0").expect("nul only"), Vec::new());
    }

    #[test]
    fn parses_recorded_stash_list_with_reflog_and_fallback_subjects() {
        let mut raw = Vec::new();
        raw.extend_from_slice(
            b"1111111111111111111111111111111111111111\0\
aaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbb cccccccccccccccccccccccccccccccccccccccc\0\
1733600200\0refs/stash@{0}\0On main: custom stash message\0On main: custom stash message\0",
        );
        raw.extend_from_slice(
            b"2222222222222222222222222222222222222222\0\
dddddddddddddddddddddddddddddddddddddddd\0\
1733600100\0\0\0WIP on detached: caf\xc3\xa9\0",
        );

        let parsed = parse_stash_list_z(&raw).expect("parse stash list");
        assert_eq!(
            parsed,
            vec![
                StashEntry {
                    hash: "1111111111111111111111111111111111111111".to_owned(),
                    base_commit: "aaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbb".to_owned(),
                    message: "On main: custom stash message".to_owned(),
                    timestamp: 1_733_600_200,
                    selector: Some("refs/stash@{0}".to_owned()),
                },
                StashEntry {
                    hash: "2222222222222222222222222222222222222222".to_owned(),
                    base_commit: "dddddddddddddddddddddddddddddddddddddddd".to_owned(),
                    message: "WIP on detached: café".to_owned(),
                    timestamp: 1_733_600_100,
                    selector: None,
                },
            ]
        );
    }

    #[test]
    fn normalizes_valid_and_invalid_stash_selectors() {
        assert_eq!(
            normalize_stash_selector("refs/stash@{0}"),
            Some("refs/stash@{0}".to_owned())
        );
        assert_eq!(
            normalize_stash_selector("stash@{12}"),
            Some("refs/stash@{12}".to_owned())
        );
        assert_eq!(normalize_stash_selector("stash@{}"), None);
        assert_eq!(normalize_stash_selector("stash@{abc}"), None);
        assert_eq!(normalize_stash_selector(""), None);
    }

    #[test]
    fn rejects_malformed_stash_list_records() {
        assert!(parse_stash_list_z(b"1111111111111111111111111111111111111111\0bad").is_err());
        assert!(
            parse_stash_list_z(
                b"not-an-oid\0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x001733600000\0stash@{0}\0msg\0msg\0"
            )
            .is_err()
        );
        assert!(
            parse_stash_list_z(
                b"1111111111111111111111111111111111111111\0\x001733600000\0stash@{0}\0msg\0msg\0"
            )
            .is_err()
        );
    }

    fn expect_created_stash(result: CreateStashResult) -> StashEntry {
        match result {
            CreateStashResult::Created { stash } => Some(stash),
            CreateStashResult::NothingToStash => None,
        }
        .expect("expected Created stash result")
    }

    #[test]
    fn integration_create_stash_includes_untracked_leaves_clean_tree_and_keeps_ignored() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        fs::write(repo_dir.join(".gitignore"), "*.ignored\n").expect("write gitignore");
        git_run(&runner, &repo_dir, ["add", ".gitignore"]);
        let base_sha = commit_file(&runner, &repo_dir, "tracked.txt", "base\n", "base commit");

        let nothing = create_stash(&runner, &repo_dir, None).expect("clean repo stash");
        assert_eq!(nothing, CreateStashResult::NothingToStash);

        // Dirty tracked, staged, untracked, and ignored files.
        fs::write(repo_dir.join("tracked.txt"), "modified\n").expect("modify tracked");
        fs::write(repo_dir.join("staged.txt"), "staged\n").expect("write staged");
        git_run(&runner, &repo_dir, ["add", "staged.txt"]);
        fs::write(repo_dir.join("untracked.txt"), "untracked\n").expect("write untracked");
        fs::write(repo_dir.join("keep.ignored"), "ignored\n").expect("write ignored");

        let stash = expect_created_stash(
            create_stash(&runner, &repo_dir, Some("my wip")).expect("create stash succeeds"),
        );
        assert_eq!(stash.base_commit, base_sha);
        assert!(stash.message.contains("my wip"));
        assert!(is_valid_commit_oid(&stash.hash));

        // Working copy must now be clean, untracked removed, ignored kept.
        let status = read_working_copy_status(&runner, &repo_dir).expect("status after stash");
        assert_eq!(status.changed_file_count, 0);
        assert_eq!(status.entries, []);
        assert!(!repo_dir.join("untracked.txt").exists());
        assert!(!repo_dir.join("staged.txt").exists());
        assert_eq!(
            fs::read_to_string(repo_dir.join("tracked.txt")).expect("read tracked"),
            "base\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("keep.ignored")).expect("read ignored"),
            "ignored\n"
        );

        let listed = read_stashes(&runner, &repo_dir, true).expect("read stashes");
        assert_eq!(listed, vec![stash]);
    }

    #[test]
    fn integration_reads_stash_whose_base_commit_is_on_no_branch() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let root_sha = commit_file(&runner, &repo_dir, "a.txt", "root\n", "root");
        git_run(&runner, &repo_dir, ["checkout", "--detach", &root_sha]);
        let orphan_base = commit_file(
            &runner,
            &repo_dir,
            "orphan.txt",
            "orphan\n",
            "orphan base commit",
        );

        fs::write(repo_dir.join("a.txt"), "stashed change\n").expect("dirty tracked");
        fs::write(repo_dir.join("extra.txt"), "extra untracked\n").expect("untracked");
        let orphan_stash = expect_created_stash(
            create_stash(&runner, &repo_dir, Some("on detached base"))
                .expect("create orphan stash"),
        );
        assert_eq!(orphan_stash.base_commit, orphan_base);

        // Switch back to main so `orphan_base` is not on any branch or tag.
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        let stashes = read_stashes(&runner, &repo_dir, true).expect("list stashes");
        assert_eq!(stashes, vec![orphan_stash]);
    }

    #[test]
    fn integration_refuses_apply_and_pop_when_working_copy_is_dirty() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "a.txt", "root\n", "root");
        fs::write(repo_dir.join("a.txt"), "stashed change\n").expect("dirty tracked");
        let stash = expect_created_stash(
            create_stash(&runner, &repo_dir, Some("first stash")).expect("create first stash"),
        );

        fs::write(repo_dir.join("dirty.txt"), "dirty\n").expect("dirty untracked");
        let refused_apply =
            apply_stash(&runner, &repo_dir, &stash.hash, None, None).expect("refused apply");
        assert!(matches!(
            refused_apply,
            ApplyStashResult::RefusedDirtyWorkingCopy {
                changed_file_count: 1,
                ..
            }
        ));
        let refused_pop =
            pop_stash(&runner, &repo_dir, &stash.hash, None, None).expect("refused pop");
        assert!(matches!(
            refused_pop,
            ApplyStashResult::RefusedDirtyWorkingCopy {
                changed_file_count: 1,
                ..
            }
        ));
    }

    #[test]
    fn integration_apply_pop_and_drop_target_stash_by_hash() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "a.txt", "root\n", "root");

        fs::write(repo_dir.join("a.txt"), "stashed change\n").expect("dirty tracked");
        fs::write(repo_dir.join("extra.txt"), "extra untracked\n").expect("untracked");
        let first_stash = expect_created_stash(
            create_stash(&runner, &repo_dir, Some("first stash")).expect("create first stash"),
        );

        // Push a second stash so `first_stash` moves from refs/stash@{0} to refs/stash@{1}.
        fs::write(repo_dir.join("second.txt"), "second\n").expect("second untracked");
        let second_stash = expect_created_stash(
            create_stash(&runner, &repo_dir, Some("second stash")).expect("create second stash"),
        );

        // Apply older stash by hash: restores its files and keeps both stashes.
        let applied = apply_stash(
            &runner,
            &repo_dir,
            &first_stash.hash,
            first_stash.selector.as_deref(),
            Some(&first_stash.message),
        )
        .expect("apply by hash");
        assert_eq!(
            applied,
            ApplyStashResult::Applied {
                hash: first_stash.hash.clone(),
                dropped: false,
            }
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("a.txt")).expect("read applied a.txt"),
            "stashed change\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("extra.txt")).expect("read applied extra.txt"),
            "extra untracked\n"
        );
        assert_eq!(
            read_stashes(&runner, &repo_dir, true)
                .expect("still 2")
                .len(),
            2
        );

        // Reset working copy clean, then pop `second_stash` by hash and verify only `first_stash` remains.
        git_run(&runner, &repo_dir, ["reset", "--hard", "HEAD"]);
        git_run(&runner, &repo_dir, ["clean", "-fd"]);

        let popped = pop_stash(
            &runner,
            &repo_dir,
            &second_stash.hash,
            second_stash.selector.as_deref(),
            Some(&second_stash.message),
        )
        .expect("pop second");
        assert_eq!(
            popped,
            ApplyStashResult::Applied {
                hash: second_stash.hash.clone(),
                dropped: true,
            }
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("second.txt")).expect("read popped second"),
            "second\n"
        );
        let mut expected_first = first_stash.clone();
        expected_first.selector = Some("refs/stash@{0}".to_owned());
        assert_eq!(
            read_stashes(&runner, &repo_dir, true).expect("one left"),
            vec![expected_first]
        );

        git_run(&runner, &repo_dir, ["clean", "-fd"]);
        let dropped =
            drop_stash(&runner, &repo_dir, &first_stash.hash, None, None).expect("drop first");
        assert_eq!(
            dropped,
            DropStashResult::Dropped {
                hash: first_stash.hash.clone(),
                message: first_stash.message,
            }
        );
        assert_eq!(
            read_stashes(&runner, &repo_dir, false).expect("none left"),
            []
        );
        assert_eq!(
            drop_stash(&runner, &repo_dir, &first_stash.hash, None, None).expect("drop missing"),
            DropStashResult::NotFound {
                hash: first_stash.hash,
            }
        );
    }

    #[test]
    fn integration_conflicted_apply_and_pop_preserve_stash_and_report_conflicts() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "conflict.txt", "line 1\n", "base");
        fs::write(repo_dir.join("conflict.txt"), "stash edit\n").expect("write stash edit");
        let stash = expect_created_stash(
            create_stash(&runner, &repo_dir, Some("conflicting stash")).expect("create stash"),
        );

        commit_file(
            &runner,
            &repo_dir,
            "conflict.txt",
            "main edit\n",
            "diverge main",
        );

        let applied = apply_stash(&runner, &repo_dir, &stash.hash, None, None)
            .expect("conflicted apply reports conflicts");
        assert_eq!(
            applied,
            ApplyStashResult::Conflicted {
                hash: stash.hash.clone(),
                message: stash.message.clone(),
                conflict_count: 1,
            }
        );
        let status = read_working_copy_status(&runner, &repo_dir).expect("conflicted status");
        assert!(status.entries.iter().any(|entry| entry.conflicted));
        assert_eq!(status.operation, RepositoryOperation::None);
        assert_eq!(
            status.stash_apply,
            Some(StashApplyState {
                stash_hash: stash.hash.clone(),
                stash_message: stash.message.clone(),
            })
        );
        assert_eq!(
            read_stashes(&runner, &repo_dir, true).expect("stash preserved"),
            vec![stash.clone()]
        );

        // Reset clean and verify conflicted pop also preserves the stash.
        git_run(&runner, &repo_dir, ["reset", "--hard", "HEAD"]);
        let popped = pop_stash(&runner, &repo_dir, &stash.hash, None, None)
            .expect("conflicted pop reports conflicts");
        assert!(matches!(popped, ApplyStashResult::Conflicted { .. }));
        assert_eq!(
            read_stashes(&runner, &repo_dir, true).expect("stash preserved on pop conflict"),
            vec![stash]
        );
    }

    #[test]
    fn integration_drop_and_pop_succeed_when_branch_named_stash_exists() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "a.txt", "v1\n", "init");
        git_run(&runner, &repo_dir, ["branch", "stash"]);

        fs::write(repo_dir.join("a.txt"), "v2\n").expect("edit a.txt");
        let s1 = expect_created_stash(create_stash(&runner, &repo_dir, Some("first")).expect("s1"));
        fs::write(repo_dir.join("a.txt"), "v3\n").expect("edit a.txt");
        let s2 =
            expect_created_stash(create_stash(&runner, &repo_dir, Some("second")).expect("s2"));

        let dropped = drop_stash(
            &runner,
            &repo_dir,
            &s2.hash,
            s2.selector.as_deref(),
            Some(&s2.message),
        )
        .expect("drop succeeds despite branch named stash");
        assert!(matches!(dropped, DropStashResult::Dropped { .. }));

        let popped = pop_stash(&runner, &repo_dir, &s1.hash, None, Some(&s1.message))
            .expect("pop succeeds despite branch named stash");
        assert!(matches!(
            popped,
            ApplyStashResult::Applied { dropped: true, .. }
        ));
        assert_eq!(
            fs::read_to_string(repo_dir.join("a.txt")).expect("read popped"),
            "v2\n"
        );
    }

    #[test]
    fn integration_pop_restores_staged_only_changes_and_preserves_stash_on_index_conflict() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "a.txt", "base\n", "init");
        fs::write(repo_dir.join("a.txt"), "staged edit\n").expect("write staged edit");
        git_run(&runner, &repo_dir, ["add", "a.txt"]);
        fs::write(repo_dir.join("a.txt"), "base\n").expect("restore wt copy");

        let staged_stash = expect_created_stash(
            create_stash(&runner, &repo_dir, Some("staged-only")).expect("create staged stash"),
        );

        let popped = pop_stash(
            &runner,
            &repo_dir,
            &staged_stash.hash,
            staged_stash.selector.as_deref(),
            Some(&staged_stash.message),
        )
        .expect("pop restores staged edit");
        assert!(matches!(
            popped,
            ApplyStashResult::Applied { dropped: true, .. }
        ));
        let staged_diff = git_run(&runner, &repo_dir, ["diff", "--cached", "a.txt"]);
        assert!(staged_diff.contains("+staged edit"));

        // Now test index conflict on a diverged commit keeps the stash.
        let staged_again = expect_created_stash(
            create_stash(&runner, &repo_dir, Some("staged-conflict"))
                .expect("create staged stash 2"),
        );
        commit_file(&runner, &repo_dir, "a.txt", "diverged\n", "diverge");
        let err = pop_stash(&runner, &repo_dir, &staged_again.hash, None, None)
            .expect_err("index conflict fails pop");
        assert!(err.exit_code.is_some());
        assert_eq!(
            read_stashes(&runner, &repo_dir, true).expect("stash preserved"),
            vec![staged_again]
        );
    }

    #[test]
    fn integration_refuses_apply_over_ignored_file_and_create_over_ignored_directory() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        fs::write(repo_dir.join(".gitignore"), "*.ign\n").expect("write gitignore");
        git_run(&runner, &repo_dir, ["add", ".gitignore"]);
        commit_file(&runner, &repo_dir, "a.txt", "base\n", "init");

        // Case 1: force-added ignored file in stash must not overwrite local ignored file.
        fs::write(repo_dir.join("local.ign"), "from-stash\n").expect("write stash ign");
        git_run(&runner, &repo_dir, ["add", "-f", "local.ign"]);
        let ign_stash = expect_created_stash(
            create_stash(&runner, &repo_dir, Some("force-added ignored")).expect("create stash"),
        );
        fs::write(repo_dir.join("local.ign"), "local-precious\n").expect("write local ign");

        let apply_err = apply_stash(&runner, &repo_dir, &ign_stash.hash, None, None)
            .expect_err("refuses overwriting ignored file");
        assert!(apply_err.message.contains("local.ign"));
        assert_eq!(
            fs::read_to_string(repo_dir.join("local.ign")).expect("read local ign"),
            "local-precious\n"
        );
        assert_eq!(
            read_stashes(&runner, &repo_dir, true).expect("stash intact"),
            vec![ign_stash.clone()]
        );
        let pop_err = pop_stash(&runner, &repo_dir, &ign_stash.hash, None, None)
            .expect_err("pop also refuses overwriting ignored file");
        assert!(pop_err.message.contains("local.ign"));
        assert_eq!(
            fs::read_to_string(repo_dir.join("local.ign")).expect("local ign still intact"),
            "local-precious\n"
        );
        fs::remove_file(repo_dir.join("local.ign")).expect("cleanup ign");
        drop_stash(&runner, &repo_dir, &ign_stash.hash, None, None).expect("drop ign stash");

        // Case 2: tracked file replaced by directory with ignored file must refuse `create_stash`.
        fs::remove_file(repo_dir.join("a.txt")).expect("remove a.txt");
        fs::create_dir_all(repo_dir.join("a.txt")).expect("mkdir a.txt");
        fs::write(repo_dir.join("a.txt/keep.ign"), "precious\n").expect("write keep.ign");
        let create_err = create_stash(&runner, &repo_dir, Some("unsafe")).expect_err("refuse");
        assert!(create_err.message.contains("a.txt"));
        assert_eq!(
            fs::read_to_string(repo_dir.join("a.txt/keep.ign")).expect("ignored file preserved"),
            "precious\n"
        );
        assert_eq!(
            read_stashes(&runner, &repo_dir, false).expect("no stash"),
            []
        );
    }

    #[test]
    fn integration_disambiguates_duplicate_stash_commit_hashes_by_message_and_selector() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "a.txt", "v1\n", "init");
        fs::write(repo_dir.join("a.txt"), "v2\n").expect("modify a.txt");
        let duplicate_hash = git_run(&runner, &repo_dir, ["stash", "create"]);
        git_run(&runner, &repo_dir, ["reset", "--hard", "HEAD"]);
        assert!(is_valid_commit_oid(&duplicate_hash));

        // Store duplicate hash at @{2} and @{0} separated by another stash at @{1}.
        git_run(
            &runner,
            &repo_dir,
            ["stash", "store", "-m", "older-dup", &duplicate_hash],
        );
        fs::write(repo_dir.join("a.txt"), "v3\n").expect("modify v3");
        let middle =
            expect_created_stash(create_stash(&runner, &repo_dir, Some("middle")).expect("mid"));
        git_run(
            &runner,
            &repo_dir,
            ["stash", "store", "-m", "newer-dup", &duplicate_hash],
        );

        let before = read_stashes(&runner, &repo_dir, true).expect("3 stashes");
        assert_eq!(before.len(), 3);
        let older = &before[2];
        assert_eq!(older.hash, duplicate_hash);
        assert_eq!(older.message, "older-dup");

        let dropped = drop_stash(
            &runner,
            &repo_dir,
            &older.hash,
            older.selector.as_deref(),
            Some(&older.message),
        )
        .expect("drop older duplicate specifically");
        assert_eq!(
            dropped,
            DropStashResult::Dropped {
                hash: duplicate_hash.clone(),
                message: "older-dup".to_owned(),
            }
        );

        let remaining = read_stashes(&runner, &repo_dir, true).expect("2 stashes left");
        assert_eq!(remaining.len(), 2);
        assert_eq!(remaining[0].hash, duplicate_hash);
        assert_eq!(remaining[0].message, "newer-dup");
        assert_eq!(remaining[1].hash, middle.hash);
    }

    #[test]
    fn integration_allows_apply_beside_unrelated_ignored_files_and_guards_case_insensitive_dirs() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        fs::write(repo_dir.join(".gitignore"), "*.ign\nlocal/other.json\n")
            .expect("write gitignore");
        git_run(&runner, &repo_dir, ["add", ".gitignore"]);
        commit_file(&runner, &repo_dir, "tracked", "base\n", "init");

        // Stash adds local/config.json; local/other.json is ignored in the same directory.
        fs::create_dir_all(repo_dir.join("local")).expect("mkdir local");
        fs::write(repo_dir.join("local/config.json"), "{\"ok\":true}\n").expect("write config");
        let cfg_stash = expect_created_stash(
            create_stash(&runner, &repo_dir, Some("add local config")).expect("stash config"),
        );

        fs::create_dir_all(repo_dir.join("local")).expect("mkdir local");
        fs::write(repo_dir.join("local/other.json"), "{\"keep\":true}\n").expect("write other");
        let applied = apply_stash(
            &runner,
            &repo_dir,
            &cfg_stash.hash,
            cfg_stash.selector.as_deref(),
            Some(&cfg_stash.message),
        )
        .expect("apply beside unrelated ignored file succeeds");
        assert!(matches!(applied, ApplyStashResult::Applied { .. }));
        assert_eq!(
            fs::read_to_string(repo_dir.join("local/config.json")).expect("read config"),
            "{\"ok\":true}\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("local/other.json")).expect("keep other"),
            "{\"keep\":true}\n"
        );

        git_run(&runner, &repo_dir, ["reset", "--hard", "HEAD"]);
        git_run(&runner, &repo_dir, ["clean", "-fd"]);

        // Case-insensitive volume check: tracked replaced by TRACKED/keep.ign must refuse stash.
        git_run(&runner, &repo_dir, ["config", "core.ignorecase", "true"]);
        fs::remove_file(repo_dir.join("tracked")).expect("rm tracked");
        fs::create_dir_all(repo_dir.join("TRACKED")).expect("mkdir TRACKED");
        fs::write(repo_dir.join("TRACKED/keep.ign"), "precious\n").expect("write keep.ign");

        let err = create_stash(&runner, &repo_dir, Some("case collide"))
            .expect_err("case-folded directory collision must be refused");
        assert!(err.message.contains("TRACKED") || err.message.contains("tracked"));
        assert_eq!(
            fs::read_to_string(repo_dir.join("TRACKED/keep.ign")).expect("keep.ign intact"),
            "precious\n"
        );
    }

    #[test]
    fn integration_refuses_stash_during_merge_and_for_untracked_embedded_repo() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "conflict.txt", "base\n", "base");
        git_run(&runner, &repo_dir, ["checkout", "-b", "side"]);
        commit_file(&runner, &repo_dir, "conflict.txt", "side\n", "side");
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "conflict.txt", "main\n", "main");

        let _ = runner.run_git(&repo_dir, GitRunMode::Mutation, ["merge", "side"]);
        fs::write(repo_dir.join("conflict.txt"), "resolved\n").expect("resolve conflict");
        git_run(&runner, &repo_dir, ["add", "conflict.txt"]);
        let merge_head_before = fs::read_to_string(repo_dir.join(".git/MERGE_HEAD")).expect("mh");

        let merge_err = create_stash(&runner, &repo_dir, Some("during merge"))
            .expect_err("refuse stash while merge in progress");
        assert!(merge_err.message.contains("merge is in progress"));
        assert_eq!(
            fs::read_to_string(repo_dir.join(".git/MERGE_HEAD")).expect("mh still intact"),
            merge_head_before
        );
        git_run(&runner, &repo_dir, ["merge", "--abort"]);

        // Untracked embedded repository must refuse before creating an empty stash.
        let nested = repo_dir.join("nested");
        init_repo(&runner, &nested);
        fs::write(nested.join("inner.txt"), "inner\n").expect("write inner");
        let nested_err = create_stash(&runner, &repo_dir, Some("nested repo"))
            .expect_err("refuse stashing embedded repository");
        assert!(nested_err.message.contains("embedded repository"));
        assert_eq!(
            read_stashes(&runner, &repo_dir, false).expect("no stash created"),
            []
        );
    }

    #[test]
    fn verifies_dropped_stash_without_localized_output_and_detects_concurrent_shift() {
        let a = StashEntry {
            hash: "1111111111111111111111111111111111111111".to_owned(),
            base_commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
            message: "On main: A".to_owned(),
            timestamp: 100,
            selector: Some("refs/stash@{0}".to_owned()),
        };
        let b = StashEntry {
            hash: "2222222222222222222222222222222222222222".to_owned(),
            base_commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
            message: "On main: B".to_owned(),
            timestamp: 90,
            selector: Some("refs/stash@{1}".to_owned()),
        };
        let ext = StashEntry {
            hash: "3333333333333333333333333333333333333333".to_owned(),
            base_commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
            message: "On main: ext".to_owned(),
            timestamp: 110,
            selector: Some("refs/stash@{0}".to_owned()),
        };

        assert!(verify_dropped_from_reflog(
            &[a.clone(), b.clone()],
            std::slice::from_ref(&a),
            &b
        ));
        assert!(verify_dropped_from_reflog(
            std::slice::from_ref(&a),
            &[],
            &a
        ));
        // Concurrent push + store re-adding A while removing wrong entry must fail verification.
        assert!(!verify_dropped_from_reflog(
            &[a.clone(), b.clone()],
            &[ext, b.clone()],
            &b
        ));
    }
}
