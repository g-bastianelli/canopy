use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ffi::OsStr;
use std::fs;
use std::io::ErrorKind;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::discard::{remove_empty_parent_dirs, run_git_path_chunks};
use crate::git::error::{CommandError, FailureClass};
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::git::status::{RepositoryOperation, WorkingCopyEntry, read_working_copy_status};

/// Conflicted stash apply that Canopy started and still holds (AC-029, D18).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StashApplyState {
    pub stash_hash: String,
    pub stash_message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ConflictStageOids {
    pub(crate) base: Option<(String, String)>,
    pub(crate) current: Option<(String, String)>,
    pub(crate) incoming: Option<(String, String)>,
}

pub(crate) type UnmergedConflictMap = BTreeMap<Vec<u8>, ConflictStageOids>;

#[derive(Clone)]
struct HeldStashApply {
    generation: u64,
    state: StashApplyState,
    head_oid: String,
    touched_paths: Vec<Vec<u8>>,
    original_conflicts: UnmergedConflictMap,
    abort_in_progress: bool,
}

#[derive(Default)]
struct HeldAppliesStore {
    next_generation: u64,
    by_repo: HashMap<PathBuf, HeldStashApply>,
}

// In memory only: after a relaunch the conflicts follow AC-089 without a banner (D18).
static HELD_STASH_APPLIES: OnceLock<Mutex<HeldAppliesStore>> = OnceLock::new();

fn held_store() -> MutexGuard<'static, HeldAppliesStore> {
    HELD_STASH_APPLIES
        .get_or_init(|| Mutex::new(HeldAppliesStore::default()))
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

fn repo_key(repo_path: &Path) -> PathBuf {
    fs::canonicalize(repo_path).unwrap_or_else(|_| repo_path.to_path_buf())
}

/// Captures the held-apply generation before a concurrent status read starts so
/// stale reads cannot clear a newer stash apply.
pub(crate) fn current_generation(repo_path: &Path) -> Option<u64> {
    let store = held_store();
    if store.by_repo.is_empty() {
        return None;
    }
    store
        .by_repo
        .get(&repo_key(repo_path))
        .map(|held| held.generation)
}

/// Records a stash apply that stopped with conflicts, with every path it
/// touched and its exact unmerged stage OIDs, so Abort restores only those
/// paths and refuses replaced conflicts (D21).
pub(crate) fn hold_stash_apply(
    repo_path: &Path,
    state: StashApplyState,
    head_oid: String,
    touched_paths: Vec<Vec<u8>>,
    original_conflicts: UnmergedConflictMap,
) {
    let mut store = held_store();
    store.next_generation = store.next_generation.saturating_add(1);
    let generation = store.next_generation;
    store.by_repo.insert(
        repo_key(repo_path),
        HeldStashApply {
            generation,
            state,
            head_oid,
            touched_paths,
            original_conflicts,
            abort_in_progress: false,
        },
    );
}

fn mark_abort_in_progress(key: &Path, generation: u64) {
    let mut store = held_store();
    if let Some(held) = store.by_repo.get_mut(key)
        && held.generation == generation
    {
        held.abort_in_progress = true;
    }
}

fn clear_if_generation(key: &Path, generation: u64) {
    let mut store = held_store();
    if store
        .by_repo
        .get(key)
        .is_some_and(|held| held.generation == generation)
    {
        store.by_repo.remove(key);
    }
}

pub(crate) fn read_unmerged_conflicts(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<UnmergedConflictMap, CommandError> {
    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["ls-files", "--unmerged", "-z"],
    )?;
    let mut conflicts: UnmergedConflictMap = BTreeMap::new();
    for record in output.stdout.split(|&byte| byte == b'\0') {
        if record.is_empty() {
            continue;
        }
        let Some(tab_pos) = record.iter().position(|&byte| byte == b'\t') else {
            continue;
        };
        let Ok(meta) = std::str::from_utf8(&record[..tab_pos]) else {
            continue;
        };
        let path = &record[tab_pos + 1..];
        let mut parts = meta.split_ascii_whitespace();
        let (Some(mode), Some(oid), Some(stage)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let entry = conflicts.entry(path.to_vec()).or_default();
        let token = (mode.to_owned(), oid.to_owned());
        match stage {
            "1" => entry.base = Some(token),
            "2" => entry.current = Some(token),
            "3" => entry.incoming = Some(token),
            _ => {}
        }
    }
    Ok(conflicts)
}

fn read_head_oid(runner: &ProcessRunner, repo_path: &Path) -> Result<Option<String>, CommandError> {
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
    )?;
    if !output.success {
        return Ok(None);
    }
    let trimmed = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    Ok((!trimmed.is_empty()).then_some(trimmed))
}

fn conflicts_still_belong_to_apply(
    runner: &ProcessRunner,
    repo_path: &Path,
    held: &HeldStashApply,
    entries: &[WorkingCopyEntry],
) -> Result<bool, CommandError> {
    if read_head_oid(runner, repo_path)?.as_deref() != Some(held.head_oid.as_str()) {
        return Ok(false);
    }
    let current_conflicts = read_unmerged_conflicts(runner, repo_path)?;
    let remaining_match = current_conflicts
        .iter()
        .all(|(path, stages)| held.original_conflicts.get(path) == Some(stages));
    if held.abort_in_progress {
        // An interrupted Abort may have removed the last unmerged index entry
        // before a later step failed; keep the hold retryable while changes remain.
        return Ok(!entries.is_empty() && remaining_match);
    }
    Ok(!current_conflicts.is_empty() && remaining_match)
}

/// Returns the held stash apply while at least one of its original conflicts
/// still matches and no other operation runs; otherwise forgets it (AC-083).
/// Transient Git read errors are propagated without discarding the hold.
pub(crate) fn current_stash_apply(
    runner: &ProcessRunner,
    repo_path: &Path,
    operation: RepositoryOperation,
    entries: &[WorkingCopyEntry],
    observed_generation: Option<u64>,
) -> Result<Option<StashApplyState>, CommandError> {
    let Some(observed_gen) = observed_generation else {
        return Ok(None);
    };
    let key = repo_key(repo_path);
    let held = {
        let store = held_store();
        let Some(current) = store.by_repo.get(&key) else {
            return Ok(None);
        };
        if current.generation != observed_gen {
            return Ok(None);
        }
        current.clone()
    };

    let has_conflicted_entries = entries.iter().any(|entry| entry.conflicted);
    if operation == RepositoryOperation::None
        && (has_conflicted_entries || held.abort_in_progress)
        && conflicts_still_belong_to_apply(runner, repo_path, &held, entries)?
    {
        return Ok(Some(held.state));
    }

    clear_if_generation(&key, held.generation);
    Ok(None)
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

fn fold_path(path: &[u8]) -> Vec<u8> {
    match std::str::from_utf8(path) {
        Ok(text) => text.to_lowercase().into_bytes(),
        Err(_) => path.to_ascii_lowercase(),
    }
}

struct HeadTreeIndex {
    files: BTreeSet<Vec<u8>>,
    dirs: BTreeSet<Vec<u8>>,
    folded_files: BTreeSet<Vec<u8>>,
    folded_dirs: BTreeSet<Vec<u8>>,
}

fn read_head_tree_index(
    runner: &ProcessRunner,
    repo_path: &Path,
    ignore_case: bool,
) -> Result<HeadTreeIndex, CommandError> {
    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["ls-tree", "-r", "-z", "--name-only", "--full-tree", "HEAD"],
    )?;
    let mut files = BTreeSet::new();
    let mut dirs = BTreeSet::new();
    let mut folded_files = BTreeSet::new();
    let mut folded_dirs = BTreeSet::new();
    for name in output.stdout.split(|&byte| byte == b'\0') {
        if name.is_empty() {
            continue;
        }
        files.insert(name.to_vec());
        if ignore_case {
            folded_files.insert(fold_path(name));
        }
        let mut slice = name;
        while let Some(slash_idx) = slice.iter().rposition(|&byte| byte == b'/') {
            slice = &slice[..slash_idx];
            if !dirs.insert(slice.to_vec()) {
                break;
            }
            if ignore_case {
                folded_dirs.insert(fold_path(slice));
            }
        }
    }
    Ok(HeadTreeIndex {
        files,
        dirs,
        folded_files,
        folded_dirs,
    })
}

fn ensure_no_symlink_ancestors(repo_path: &Path, path_bytes: &[u8]) -> Result<(), CommandError> {
    let rel_path = Path::new(OsStr::from_bytes(path_bytes));
    let mut ancestor = rel_path.parent();
    while let Some(rel_dir) = ancestor {
        if rel_dir.as_os_str().is_empty() {
            break;
        }
        let full_dir = repo_path.join(rel_dir);
        match fs::symlink_metadata(&full_dir) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(CommandError::internal(format!(
                    "Cannot abort the stash apply because `{}` traverses a symbolic link.",
                    String::from_utf8_lossy(path_bytes)
                )));
            }
            Ok(_) => {}
            Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
            Err(err) => {
                return Err(CommandError::internal(format!(
                    "Failed to inspect `{}` before aborting the stash apply: {err}",
                    full_dir.display()
                )));
            }
        }
        ancestor = rel_dir.parent();
    }
    Ok(())
}

fn ensure_removable_paths(repo_path: &Path, paths: &[Vec<u8>]) -> Result<(), CommandError> {
    for path_bytes in paths {
        ensure_no_symlink_ancestors(repo_path, path_bytes)?;
        let full_path = repo_path.join(OsStr::from_bytes(path_bytes));
        match fs::symlink_metadata(&full_path) {
            Ok(meta) if meta.file_type().is_dir() => {
                return Err(CommandError::internal(format!(
                    "Cannot abort the stash apply because `{}` is now a directory.",
                    String::from_utf8_lossy(path_bytes)
                )));
            }
            Ok(_) => {}
            Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
            Err(err) => {
                return Err(CommandError::internal(format!(
                    "Failed to inspect `{}` before aborting the stash apply: {err}",
                    full_path.display()
                )));
            }
        }
    }
    Ok(())
}

fn directory_contains_only_planned_removals(
    dir: &Path,
    rel_prefix: &[u8],
    planned_removals: &BTreeSet<Vec<u8>>,
    ignore_case: bool,
) -> Result<bool, CommandError> {
    let entries = fs::read_dir(dir).map_err(|err| {
        CommandError::internal(format!(
            "Failed to inspect directory `{}` before aborting the stash apply: {err}",
            dir.display()
        ))
    })?;
    let mut saw_any = false;
    for entry_res in entries {
        let entry = entry_res.map_err(|err| {
            CommandError::internal(format!(
                "Failed to read directory `{}` before aborting the stash apply: {err}",
                dir.display()
            ))
        })?;
        saw_any = true;
        let name_bytes = entry.file_name();
        let mut child_rel = Vec::with_capacity(rel_prefix.len() + 1 + name_bytes.len());
        child_rel.extend_from_slice(rel_prefix);
        child_rel.push(b'/');
        child_rel.extend_from_slice(name_bytes.as_bytes());
        let file_type = entry.file_type().map_err(|err| {
            CommandError::internal(format!(
                "Failed to inspect `{}` before aborting the stash apply: {err}",
                entry.path().display()
            ))
        })?;
        if file_type.is_dir() {
            if !directory_contains_only_planned_removals(
                &entry.path(),
                &child_rel,
                planned_removals,
                ignore_case,
            )? {
                return Ok(false);
            }
        } else {
            let lookup = if ignore_case {
                fold_path(&child_rel)
            } else {
                child_rel
            };
            if !planned_removals.contains(&lookup) {
                return Ok(false);
            }
        }
    }
    Ok(saw_any)
}

fn ensure_restore_paths_safe(
    repo_path: &Path,
    to_restore: &[Vec<u8>],
    to_remove: &[Vec<u8>],
    ignore_case: bool,
) -> Result<(), CommandError> {
    let planned_removals: BTreeSet<Vec<u8>> = to_remove
        .iter()
        .map(|path| {
            if ignore_case {
                fold_path(path)
            } else {
                path.clone()
            }
        })
        .collect();

    for path_bytes in to_restore {
        let rel_path = Path::new(OsStr::from_bytes(path_bytes));
        let full_path = repo_path.join(rel_path);
        match fs::symlink_metadata(&full_path) {
            Ok(meta) if meta.file_type().is_dir() => {
                if !directory_contains_only_planned_removals(
                    &full_path,
                    path_bytes,
                    &planned_removals,
                    ignore_case,
                )? {
                    return Err(CommandError::internal(format!(
                        "Cannot abort the stash apply because a directory exists at `{}`.",
                        String::from_utf8_lossy(path_bytes)
                    )));
                }
            }
            Ok(_) => {}
            Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
            Err(err) => {
                return Err(CommandError::internal(format!(
                    "Failed to inspect `{}` before aborting the stash apply: {err}",
                    full_path.display()
                )));
            }
        }

        let mut ancestor = rel_path.parent();
        while let Some(rel_dir) = ancestor {
            if rel_dir.as_os_str().is_empty() {
                break;
            }
            let full_dir = repo_path.join(rel_dir);
            let dir_bytes = rel_dir.as_os_str().as_bytes();
            let lookup = if ignore_case {
                fold_path(dir_bytes)
            } else {
                dir_bytes.to_vec()
            };
            match fs::symlink_metadata(&full_dir) {
                Ok(meta) if !meta.file_type().is_dir() && !planned_removals.contains(&lookup) => {
                    return Err(CommandError::internal(format!(
                        "Cannot abort the stash apply because `{}` is not a directory.",
                        rel_dir.display()
                    )));
                }
                Ok(_) => {}
                Err(err)
                    if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
                Err(err) => {
                    return Err(CommandError::internal(format!(
                        "Failed to inspect `{}` before aborting the stash apply: {err}",
                        full_dir.display()
                    )));
                }
            }
            ancestor = rel_dir.parent();
        }
    }
    Ok(())
}

fn remove_worktree_file(repo_path: &Path, path_bytes: &[u8]) -> Result<(), CommandError> {
    let rel_path = Path::new(OsStr::from_bytes(path_bytes));
    match fs::remove_file(repo_path.join(rel_path)) {
        Ok(()) => {}
        Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
        Err(err) => {
            return Err(CommandError::internal(format!(
                "Failed to remove `{}` while aborting the stash apply: {err}",
                String::from_utf8_lossy(path_bytes)
            )));
        }
    }
    remove_empty_parent_dirs(repo_path, rel_path)
}

struct AbortPathPlan {
    to_restore: Vec<Vec<u8>>,
    index_to_remove: Vec<Vec<u8>>,
    worktree_to_remove: Vec<Vec<u8>>,
}

fn plan_abort_paths(
    repo_path: &Path,
    touched_paths: Vec<Vec<u8>>,
    head_tree: &HeadTreeIndex,
    ignore_case: bool,
) -> AbortPathPlan {
    let mut to_restore = Vec::new();
    let mut non_head_candidates = Vec::new();
    for path in touched_paths {
        if head_tree.files.contains(&path) {
            to_restore.push(path);
        } else if !head_tree.dirs.contains(&path) {
            non_head_candidates.push(path);
        } else {
            // A stash can replace a HEAD directory (e.g. `d/x`) with a regular file or symlink `d`.
            // Plan removal for that replacement entry, but never remove an existing directory.
            let is_existing_dir = matches!(
                fs::symlink_metadata(repo_path.join(OsStr::from_bytes(&path))),
                Ok(meta) if meta.file_type().is_dir()
            );
            if !is_existing_dir {
                non_head_candidates.push(path);
            }
        }
    }

    let mut restored_folded_files = BTreeSet::new();
    let mut restored_folded_dirs = BTreeSet::new();
    if ignore_case {
        for path in &to_restore {
            restored_folded_files.insert(fold_path(path));
            let mut slice = path.as_slice();
            while let Some(slash_idx) = slice.iter().rposition(|&byte| byte == b'/') {
                slice = &slice[..slash_idx];
                if !restored_folded_dirs.insert(fold_path(slice)) {
                    break;
                }
            }
        }
    }

    let mut index_to_remove = Vec::new();
    let mut worktree_to_remove = Vec::new();
    for path in non_head_candidates {
        // Always remove exact non-HEAD index entries (e.g. case-only rename target `FILE`),
        // but unlink from the working tree only when it cannot delete an untouched case-folded HEAD path.
        index_to_remove.push(path.clone());
        if ignore_case {
            let folded = fold_path(&path);
            let aliases_untouched_head = (head_tree.folded_files.contains(&folded)
                && !restored_folded_files.contains(&folded))
                || (head_tree.folded_dirs.contains(&folded)
                    && !restored_folded_dirs.contains(&folded));
            if !aliases_untouched_head {
                worktree_to_remove.push(path);
            }
        } else {
            worktree_to_remove.push(path);
        }
    }

    AbortPathPlan {
        to_restore,
        index_to_remove,
        worktree_to_remove,
    }
}

/// Aborts the conflicted stash apply held by Canopy: every path the stash
/// touched returns to `HEAD` in the index and the working tree, paths absent
/// from `HEAD` are removed, other files and the stash stay untouched (AC-082, D21).
pub(crate) fn abort_stash_apply(
    runner: &ProcessRunner,
    repo_path: &Path,
    stash_hash: &str,
) -> Result<(), CommandError> {
    let key = repo_key(repo_path);
    let held = {
        let store = held_store();
        let Some(current) = store.by_repo.get(&key) else {
            return Err(CommandError::internal(
                "No conflicted stash apply started by Canopy is in progress.",
            ));
        };
        if current.state.stash_hash != stash_hash {
            return Err(CommandError::internal(
                "The stash apply in progress changed before Abort started. Reload and confirm again.",
            ));
        }
        current.clone()
    };

    // Reading the status also verifies HEAD and conflict ownership, forgetting stale holds.
    let status = read_working_copy_status(runner, repo_path)?;
    if status.stash_apply.is_none() {
        return Err(CommandError::internal(
            "No conflicted file of this stash apply remains, so the applied changes stay in the working copy.",
        ));
    }
    if let Some(lock_path) = runner.detect_index_lock(repo_path) {
        return Err(CommandError::from_git_failure(
            "git checkout HEAD".to_owned(),
            None,
            b"",
            b"",
            FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            },
        ));
    }

    let ignore_case = is_repo_ignore_case(runner, repo_path);
    let head_tree = read_head_tree_index(runner, repo_path, ignore_case)?;
    let plan = plan_abort_paths(repo_path, held.touched_paths, &head_tree, ignore_case);
    ensure_removable_paths(repo_path, &plan.worktree_to_remove)?;
    ensure_restore_paths_safe(
        repo_path,
        &plan.to_restore,
        &plan.worktree_to_remove,
        ignore_case,
    )?;

    // Unlink worktree files before clearing unmerged index entries so a filesystem
    // failure (e.g. EACCES) leaves the index intact and Abort retryable.
    for path_bytes in &plan.worktree_to_remove {
        remove_worktree_file(repo_path, path_bytes)?;
    }
    if !plan.index_to_remove.is_empty() {
        mark_abort_in_progress(&key, held.generation);
        run_git_path_chunks(
            runner,
            repo_path,
            &[
                "-c",
                "core.ignorecase=false",
                "--literal-pathspecs",
                "rm",
                "--cached",
                "-f",
                "-q",
                "--ignore-unmatch",
                "--",
            ],
            &plan.index_to_remove,
        )?;
    }
    if !plan.to_restore.is_empty() {
        mark_abort_in_progress(&key, held.generation);
        run_git_path_chunks(
            runner,
            repo_path,
            &[
                "-c",
                "submodule.recurse=false",
                "--literal-pathspecs",
                "checkout",
                "HEAD",
                "--",
            ],
            &plan.to_restore,
        )?;
    }

    clear_if_generation(&key, held.generation);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::stashes::{
        ApplyStashResult, CreateStashResult, StashEntry, apply_stash, create_stash,
    };
    use crate::shell_env::{ExecutableKind, ShellEnv};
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

    fn write(dir: &Path, rel: &str, content: &str) {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(path, content).expect("write file");
    }

    fn read(dir: &Path, rel: &str) -> String {
        fs::read_to_string(dir.join(rel)).expect("read file")
    }

    fn expect_created_stash(result: CreateStashResult) -> StashEntry {
        match result {
            CreateStashResult::Created { stash } => Some(stash),
            CreateStashResult::NothingToStash => None,
        }
        .expect("expected a created stash")
    }

    /// Stashes a conflicting edit, an unconflicting edit, a staged new file, an
    /// untracked file and a rename, then applies it onto a diverged `main`.
    fn setup_conflicted_apply(runner: &ProcessRunner, dir: &Path) -> StashApplyState {
        init_repo(runner, dir);
        write(dir, "conflict.txt", "base\n");
        write(dir, "clean.txt", "clean base\n");
        write(dir, "old.txt", "rename me\n");
        write(dir, "other.txt", "other base\n");
        git_run(runner, dir, ["add", "."]);
        git_run(runner, dir, ["commit", "-m", "base"]);

        write(dir, "conflict.txt", "stash edit\n");
        write(dir, "clean.txt", "clean stash edit\n");
        write(dir, "nested/added.txt", "staged new file\n");
        git_run(runner, dir, ["add", "nested/added.txt"]);
        write(dir, "untracked.txt", "untracked\n");
        git_run(runner, dir, ["mv", "old.txt", "renamed.txt"]);
        let stash =
            expect_created_stash(create_stash(runner, dir, Some("my work")).expect("create stash"));

        write(dir, "conflict.txt", "main edit\n");
        git_run(runner, dir, ["commit", "-am", "diverge main"]);

        let applied = apply_stash(
            runner,
            dir,
            &stash.hash,
            stash.selector.as_deref(),
            Some(&stash.message),
        )
        .expect("apply runs");
        assert!(matches!(applied, ApplyStashResult::Conflicted { .. }));
        StashApplyState {
            stash_hash: stash.hash,
            stash_message: stash.message,
        }
    }

    #[test]
    fn integration_abort_returns_touched_paths_to_head_and_keeps_other_files_and_stash() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let state = setup_conflicted_apply(&runner, &repo_dir);
        let head_before = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        assert_eq!(
            read_working_copy_status(&runner, &repo_dir)
                .expect("status")
                .stash_apply,
            Some(state.clone())
        );
        // A file outside the stash edited during resolution must survive Abort.
        write(&repo_dir, "other.txt", "user edit\n");

        let wrong_hash_err = abort_stash_apply(
            &runner,
            &repo_dir,
            "0000000000000000000000000000000000000000",
        )
        .expect_err("stale stash refused");
        assert!(wrong_hash_err.message.contains("changed"));
        assert!(read(&repo_dir, "conflict.txt").contains("<<<<<<<"));

        abort_stash_apply(&runner, &repo_dir, &state.stash_hash).expect("abort");

        assert_eq!(read(&repo_dir, "conflict.txt"), "main edit\n");
        assert_eq!(read(&repo_dir, "clean.txt"), "clean base\n");
        assert_eq!(read(&repo_dir, "old.txt"), "rename me\n");
        assert!(!repo_dir.join("renamed.txt").exists());
        assert!(!repo_dir.join("nested").exists());
        assert!(!repo_dir.join("untracked.txt").exists());
        assert_eq!(read(&repo_dir, "other.txt"), "user edit\n");
        assert_eq!(
            git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]),
            head_before
        );
        assert_eq!(
            git_run(&runner, &repo_dir, ["rev-parse", "refs/stash"]),
            state.stash_hash
        );

        let status = read_working_copy_status(&runner, &repo_dir).expect("status after abort");
        assert_eq!(status.stash_apply, None);
        assert_eq!(status.changed_file_count, 1);
        assert!(status.entries.iter().all(|entry| entry.path == "other.txt"));
    }

    #[test]
    fn integration_resolving_the_last_conflict_releases_the_apply_and_keeps_changes() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let state = setup_conflicted_apply(&runner, &repo_dir);

        // Resolved outside Canopy, as in an editor followed by `git add`.
        write(&repo_dir, "conflict.txt", "resolved\n");
        git_run(&runner, &repo_dir, ["add", "conflict.txt"]);

        let status = read_working_copy_status(&runner, &repo_dir).expect("status");
        assert_eq!(status.stash_apply, None);
        assert!(status.entries.iter().all(|entry| !entry.conflicted));
        assert_eq!(read(&repo_dir, "clean.txt"), "clean stash edit\n");
        assert_eq!(read(&repo_dir, "untracked.txt"), "untracked\n");
        assert_eq!(
            git_run(&runner, &repo_dir, ["rev-parse", "refs/stash"]),
            state.stash_hash
        );

        let err = abort_stash_apply(&runner, &repo_dir, &state.stash_hash)
            .expect_err("nothing left to abort");
        assert!(err.message.contains("No conflicted stash apply"));
        assert_eq!(read(&repo_dir, "conflict.txt"), "resolved\n");
    }

    #[test]
    fn integration_resolving_last_conflict_via_canopy_clears_apply_and_keeps_stash() {
        use crate::git::conflicts::{
            ConflictResolution, read_conflict_file, resolve_conflict_file,
        };

        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let state = setup_conflicted_apply(&runner, &repo_dir);

        let loaded =
            read_conflict_file(&runner, &repo_dir, b"conflict.txt").expect("load conflict");
        assert_eq!(loaded.operation, RepositoryOperation::None);
        assert_eq!(loaded.labels.current_label, "Current (main)");
        assert_eq!(loaded.labels.incoming_label, "Incoming");

        let resolved = resolve_conflict_file(
            &runner,
            &repo_dir,
            b"conflict.txt",
            &loaded.version,
            &ConflictResolution::Text {
                content: "resolved in canopy\n".to_owned(),
            },
        )
        .expect("resolve conflict");
        assert_eq!(resolved.remaining_conflict_count, 0);

        let status = read_working_copy_status(&runner, &repo_dir).expect("status after resolve");
        assert_eq!(status.stash_apply, None);
        assert!(status.entries.iter().all(|entry| !entry.conflicted));
        assert_eq!(read(&repo_dir, "conflict.txt"), "resolved in canopy\n");
        assert_eq!(read(&repo_dir, "clean.txt"), "clean stash edit\n");
        assert_eq!(
            git_run(&runner, &repo_dir, ["rev-parse", "refs/stash"]),
            state.stash_hash
        );
    }

    #[test]
    fn integration_abort_handles_rename_conflicts_glob_paths_and_index_lock() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);
        write(&repo_dir, "a.txt", "line1\nline2\nline3\nline4\n");
        write(&repo_dir, "routes/[id].ts", "head route\n");
        git_run(&runner, &repo_dir, ["--literal-pathspecs", "add", "."]);
        git_run(&runner, &repo_dir, ["commit", "-m", "base"]);

        write(&repo_dir, "a.txt", "line1-stash\nline2\nline3\nline4\n");
        write(&repo_dir, "routes/[id].ts", "stash route\n");
        let stash = expect_created_stash(
            create_stash(&runner, &repo_dir, Some("rename + glob")).expect("create stash"),
        );

        git_run(&runner, &repo_dir, ["mv", "a.txt", "b.txt"]);
        write(&repo_dir, "b.txt", "line1-main\nline2\nline3\nline4\n");
        git_run(&runner, &repo_dir, ["commit", "-am", "rename a to b"]);

        let applied = apply_stash(&runner, &repo_dir, &stash.hash, None, None).expect("apply");
        assert!(matches!(
            applied,
            ApplyStashResult::Conflicted {
                conflict_count: 1,
                ..
            }
        ));
        let status = read_working_copy_status(&runner, &repo_dir).expect("status");
        assert!(status.stash_apply.is_some());
        assert!(
            status
                .entries
                .iter()
                .any(|entry| entry.path == "b.txt" && entry.conflicted)
        );

        // Holding index.lock must fail with IndexLocked without deleting the lock or mutating files.
        let lock_path = repo_dir.join(".git/index.lock");
        fs::write(&lock_path, "locked").expect("write index.lock");
        let lock_err = abort_stash_apply(&runner, &repo_dir, &stash.hash)
            .expect_err("abort must fail while index.lock exists");
        assert!(matches!(
            lock_err.failure_class,
            FailureClass::IndexLocked { .. }
        ));
        assert!(lock_path.exists());
        fs::remove_file(&lock_path).expect("remove index.lock");

        abort_stash_apply(&runner, &repo_dir, &stash.hash).expect("abort restores b.txt and glob");
        assert_eq!(
            read(&repo_dir, "b.txt"),
            "line1-main\nline2\nline3\nline4\n"
        );
        assert_eq!(read(&repo_dir, "routes/[id].ts"), "head route\n");
        assert!(!repo_dir.join("a.txt").exists());
        let after = read_working_copy_status(&runner, &repo_dir).expect("clean after abort");
        assert_eq!(after.stash_apply, None);
        assert_eq!(after.changed_file_count, 0);
    }

    #[test]
    fn integration_abort_preserves_unignored_files_case_aliases_and_user_collision_dirs() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");

        // 1. Stash removing a .gitignore rule must not cause Abort to delete pre-existing ignored file.
        let ignore_repo = temp.path().join("ignore-repo");
        init_repo(&runner, &ignore_repo);
        write(&ignore_repo, ".gitignore", "local.key\n");
        write(&ignore_repo, "conflict.txt", "base\n");
        git_run(&runner, &ignore_repo, ["add", "."]);
        git_run(&runner, &ignore_repo, ["commit", "-m", "base"]);
        write(&ignore_repo, ".gitignore", "");
        write(&ignore_repo, "conflict.txt", "stash\n");
        let ignore_stash = expect_created_stash(
            create_stash(&runner, &ignore_repo, Some("unignore")).expect("stash"),
        );
        // Pre-existing ignored file created before the stash is applied (not part of the stash).
        write(&ignore_repo, "local.key", "keep-secret\n");
        write(&ignore_repo, "conflict.txt", "main\n");
        git_run(&runner, &ignore_repo, ["commit", "-am", "diverge"]);
        let applied = apply_stash(&runner, &ignore_repo, &ignore_stash.hash, None, None)
            .expect("conflicted apply");
        assert!(matches!(applied, ApplyStashResult::Conflicted { .. }));
        abort_stash_apply(&runner, &ignore_repo, &ignore_stash.hash).expect("abort");
        assert_eq!(read(&ignore_repo, "local.key"), "keep-secret\n");

        // 2. Directory created by the user at a deleted-in-stash tracked path blocks Abort without deleting user work.
        let collide_repo = temp.path().join("collide-repo");
        init_repo(&runner, &collide_repo);
        write(&collide_repo, "conflict.txt", "base\n");
        write(&collide_repo, "deleted.txt", "tracked\n");
        git_run(&runner, &collide_repo, ["add", "."]);
        git_run(&runner, &collide_repo, ["commit", "-m", "base"]);
        write(&collide_repo, "conflict.txt", "stash\n");
        git_run(&runner, &collide_repo, ["rm", "deleted.txt"]);
        let del_stash = expect_created_stash(
            create_stash(&runner, &collide_repo, Some("del tracked")).expect("stash"),
        );
        write(&collide_repo, "conflict.txt", "main\n");
        git_run(&runner, &collide_repo, ["commit", "-am", "diverge"]);
        let _ = apply_stash(&runner, &collide_repo, &del_stash.hash, None, None).expect("apply");
        write(&collide_repo, "deleted.txt/precious.txt", "keep\n");
        let err = abort_stash_apply(&runner, &collide_repo, &del_stash.hash)
            .expect_err("must refuse overwriting user directory");
        assert!(err.message.contains("directory"));
        assert_eq!(read(&collide_repo, "deleted.txt/precious.txt"), "keep\n");

        // 3. Case-folded HEAD path must not be deleted on Abort (macOS case-insensitive volume).
        let case_repo = temp.path().join("case-repo");
        init_repo(&runner, &case_repo);
        write(&case_repo, "conflict.txt", "base\n");
        write(&case_repo, "file", "base file\n");
        git_run(&runner, &case_repo, ["add", "."]);
        git_run(&runner, &case_repo, ["commit", "-m", "base"]);
        write(&case_repo, "conflict.txt", "stash\n");
        fs::remove_file(case_repo.join("file")).expect("rm file");
        let case_stash = expect_created_stash(
            create_stash(&runner, &case_repo, Some("rm lowercase")).expect("stash"),
        );
        git_run(&runner, &case_repo, ["rm", "file"]);
        write(&case_repo, "FILE", "upper\n");
        write(&case_repo, "conflict.txt", "main\n");
        git_run(&runner, &case_repo, ["add", "."]);
        git_run(&runner, &case_repo, ["commit", "-m", "replace with FILE"]);
        let _ = apply_stash(&runner, &case_repo, &case_stash.hash, None, None).expect("apply");
        write(&case_repo, "FILE", "upper edited\n");
        abort_stash_apply(&runner, &case_repo, &case_stash.hash).expect("abort");
        assert_eq!(read(&case_repo, "FILE"), "upper edited\n");
        let ls = git_run(&runner, &case_repo, ["ls-files"]);
        assert!(ls.lines().any(|line| line == "FILE"));
    }

    #[test]
    fn integration_handles_file_to_dir_conflict_replaced_conflict_ownership_and_stale_reads() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");

        // 1. File-to-directory conflict (`file` in stash vs `file/data.txt` in HEAD) aborts cleanly.
        let f2d_repo = temp.path().join("f2d-repo");
        init_repo(&runner, &f2d_repo);
        write(&f2d_repo, "file", "base\n");
        git_run(&runner, &f2d_repo, ["add", "."]);
        git_run(&runner, &f2d_repo, ["commit", "-m", "base"]);
        write(&f2d_repo, "file", "stash\n");
        let f2d_stash =
            expect_created_stash(create_stash(&runner, &f2d_repo, Some("f2d")).expect("stash"));
        git_run(&runner, &f2d_repo, ["rm", "file"]);
        write(&f2d_repo, "file/data.txt", "dir data\n");
        git_run(&runner, &f2d_repo, ["add", "."]);
        git_run(&runner, &f2d_repo, ["commit", "-m", "replace with dir"]);
        let _ = apply_stash(&runner, &f2d_repo, &f2d_stash.hash, None, None).expect("apply");
        assert!(f2d_repo.join("file~Stashed changes").exists());
        abort_stash_apply(&runner, &f2d_repo, &f2d_stash.hash).expect("abort f2d");
        assert!(!f2d_repo.join("file~Stashed changes").exists());
        assert_eq!(read(&f2d_repo, "file/data.txt"), "dir data\n");
        assert_eq!(
            read_working_copy_status(&runner, &f2d_repo)
                .expect("clean f2d")
                .changed_file_count,
            0
        );

        // 2. Replacing a conflicted apply externally with a different stash releases the old hold.
        let own_repo = temp.path().join("own-repo");
        init_repo(&runner, &own_repo);
        write(&own_repo, "conflict.txt", "base\n");
        git_run(&runner, &own_repo, ["add", "."]);
        git_run(&runner, &own_repo, ["commit", "-m", "base"]);
        write(&own_repo, "conflict.txt", "stash one\n");
        let stash_one = expect_created_stash(
            create_stash(&runner, &own_repo, Some("stash one")).expect("stash one"),
        );
        write(&own_repo, "conflict.txt", "stash two\n");
        let stash_two = expect_created_stash(
            create_stash(&runner, &own_repo, Some("stash two")).expect("stash two"),
        );
        write(&own_repo, "conflict.txt", "main\n");
        git_run(&runner, &own_repo, ["commit", "-am", "diverge"]);

        let _ = apply_stash(&runner, &own_repo, &stash_one.hash, None, None).expect("apply one");
        assert!(
            read_working_copy_status(&runner, &own_repo)
                .expect("held one")
                .stash_apply
                .is_some()
        );
        // Simulate stale concurrent status read with old generation (None): must NOT clear the new hold.
        let stale_result =
            current_stash_apply(&runner, &own_repo, RepositoryOperation::None, &[], None)
                .expect("stale check succeeds");
        assert_eq!(stale_result, None);
        assert!(
            read_working_copy_status(&runner, &own_repo)
                .expect("still held after stale read")
                .stash_apply
                .is_some()
        );

        // Reset in terminal and apply stash_two (same path, same HEAD, different incoming blob OID).
        git_run(&runner, &own_repo, ["reset", "--hard", "HEAD"]);
        let _ = runner
            .run_git_output(
                &own_repo,
                GitRunMode::Mutation,
                ["stash", "apply", "--index", &stash_two.hash],
            )
            .expect("terminal apply two");
        let replaced_status = read_working_copy_status(&runner, &own_repo).expect("replaced");
        assert_eq!(replaced_status.stash_apply, None);
        assert!(replaced_status.entries.iter().any(|entry| entry.conflicted));

        // 3. Stash apply is refused during an active rebase even when the working tree is clean.
        let op_repo = temp.path().join("op-repo");
        init_repo(&runner, &op_repo);
        write(&op_repo, "f.txt", "base\n");
        git_run(&runner, &op_repo, ["add", "."]);
        git_run(&runner, &op_repo, ["commit", "-m", "base"]);
        write(&op_repo, "f.txt", "stash\n");
        let op_stash =
            expect_created_stash(create_stash(&runner, &op_repo, Some("s")).expect("stash"));
        fs::create_dir_all(op_repo.join(".git/rebase-merge")).expect("fake rebase-merge");
        let op_err = apply_stash(&runner, &op_repo, &op_stash.hash, None, None)
            .expect_err("must refuse apply during rebase");
        assert!(op_err.message.contains("rebase is in progress"));
    }

    #[test]
    fn integration_abort_cleans_case_only_rename_index_and_checks_conflict_file_modes() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");

        // Case-only rename (`git mv file FILE`) cleans the index entry `FILE` and restores `file`.
        let rename_repo = temp.path().join("case-rename-repo");
        init_repo(&runner, &rename_repo);
        write(&rename_repo, "conflict.txt", "base\n");
        write(&rename_repo, "file", "content\n");
        git_run(&runner, &rename_repo, ["add", "."]);
        git_run(&runner, &rename_repo, ["commit", "-m", "base"]);
        write(&rename_repo, "conflict.txt", "stash\n");
        git_run(&runner, &rename_repo, ["mv", "file", "FILE"]);
        let rename_stash = expect_created_stash(
            create_stash(&runner, &rename_repo, Some("case rename")).expect("stash"),
        );
        write(&rename_repo, "conflict.txt", "main\n");
        git_run(&runner, &rename_repo, ["commit", "-am", "diverge"]);
        let _ = apply_stash(&runner, &rename_repo, &rename_stash.hash, None, None).expect("apply");
        abort_stash_apply(&runner, &rename_repo, &rename_stash.hash).expect("abort case rename");
        let rename_after = read_working_copy_status(&runner, &rename_repo).expect("status");
        assert_eq!(rename_after.changed_file_count, 0);
        assert_eq!(
            git_run(&runner, &rename_repo, ["ls-files"]),
            "conflict.txt\nfile"
        );

        // Replacing a conflict externally with identical blob OIDs but different file mode clears hold.
        let mode_repo = temp.path().join("mode-repo");
        init_repo(&runner, &mode_repo);
        write(&mode_repo, "conflict.txt", "base\n");
        git_run(&runner, &mode_repo, ["add", "."]);
        git_run(&runner, &mode_repo, ["commit", "-m", "base"]);
        write(&mode_repo, "conflict.txt", "same\n");
        let mode_644 =
            expect_created_stash(create_stash(&runner, &mode_repo, Some("644")).expect("644"));
        write(&mode_repo, "conflict.txt", "same\n");
        let mut perms = fs::metadata(mode_repo.join("conflict.txt"))
            .expect("stat")
            .permissions();
        std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o755);
        fs::set_permissions(mode_repo.join("conflict.txt"), perms).expect("chmod");
        let mode_755 =
            expect_created_stash(create_stash(&runner, &mode_repo, Some("755")).expect("755"));
        write(&mode_repo, "conflict.txt", "main\n");
        git_run(&runner, &mode_repo, ["commit", "-am", "diverge"]);
        let _ = apply_stash(&runner, &mode_repo, &mode_644.hash, None, None).expect("apply 644");
        assert!(
            read_working_copy_status(&runner, &mode_repo)
                .expect("held 644")
                .stash_apply
                .is_some()
        );
        git_run(&runner, &mode_repo, ["reset", "--hard", "HEAD"]);
        let _ = runner
            .run_git_output(
                &mode_repo,
                GitRunMode::Mutation,
                ["stash", "apply", "--index", &mode_755.hash],
            )
            .expect("apply 755");
        assert_eq!(
            read_working_copy_status(&runner, &mode_repo)
                .expect("mode mismatch clears hold")
                .stash_apply,
            None
        );
    }

    #[test]
    fn integration_abort_handles_dir_to_file_unchanged_deletions_and_retry_after_unlink_error() {
        use std::os::unix::fs::PermissionsExt;

        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");

        // 1. Directory-to-file replacement (`d/x` replaced by file `d`) aborts cleanly.
        let d2f_repo = temp.path().join("d2f-repo");
        init_repo(&runner, &d2f_repo);
        write(&d2f_repo, "conflict.txt", "base\n");
        write(&d2f_repo, "d/x", "dir file\n");
        git_run(&runner, &d2f_repo, ["add", "."]);
        git_run(&runner, &d2f_repo, ["commit", "-m", "base"]);
        write(&d2f_repo, "conflict.txt", "stash\n");
        git_run(&runner, &d2f_repo, ["rm", "d/x"]);
        write(&d2f_repo, "d", "replacement file\n");
        git_run(&runner, &d2f_repo, ["add", "d"]);
        let d2f_stash =
            expect_created_stash(create_stash(&runner, &d2f_repo, Some("d2f")).expect("stash"));
        write(&d2f_repo, "conflict.txt", "main\n");
        git_run(&runner, &d2f_repo, ["commit", "-am", "diverge"]);
        let applied =
            apply_stash(&runner, &d2f_repo, &d2f_stash.hash, None, None).expect("apply d2f");
        assert!(matches!(applied, ApplyStashResult::Conflicted { .. }));
        assert!(d2f_repo.join("d").is_file());
        abort_stash_apply(&runner, &d2f_repo, &d2f_stash.hash).expect("abort d2f");
        assert_eq!(read(&d2f_repo, "d/x"), "dir file\n");
        assert_eq!(read(&d2f_repo, "conflict.txt"), "main\n");
        assert_eq!(
            read_working_copy_status(&runner, &d2f_repo)
                .expect("clean d2f")
                .changed_file_count,
            0
        );

        // 2. Path already deleted in HEAD is not touched by apply, so user-created file survives Abort.
        let gone_repo = temp.path().join("gone-repo");
        init_repo(&runner, &gone_repo);
        write(&gone_repo, "conflict.txt", "base\n");
        write(&gone_repo, "gone.txt", "old\n");
        git_run(&runner, &gone_repo, ["add", "."]);
        git_run(&runner, &gone_repo, ["commit", "-m", "base"]);
        write(&gone_repo, "conflict.txt", "stash\n");
        fs::remove_file(gone_repo.join("gone.txt")).expect("rm gone");
        let gone_stash =
            expect_created_stash(create_stash(&runner, &gone_repo, Some("gone")).expect("stash"));
        git_run(&runner, &gone_repo, ["rm", "gone.txt"]);
        write(&gone_repo, "conflict.txt", "main\n");
        git_run(&runner, &gone_repo, ["commit", "-am", "head deletes gone"]);
        let _ = apply_stash(&runner, &gone_repo, &gone_stash.hash, None, None).expect("apply gone");
        write(&gone_repo, "gone.txt", "new user file\n");
        abort_stash_apply(&runner, &gone_repo, &gone_stash.hash).expect("abort gone");
        assert_eq!(read(&gone_repo, "gone.txt"), "new user file\n");
        assert_eq!(read(&gone_repo, "conflict.txt"), "main\n");

        // 3. Failed unlink on sole unmerged DU conflict keeps Abort retryable after fixing permissions.
        let retry_repo = temp.path().join("retry-repo");
        init_repo(&runner, &retry_repo);
        write(&retry_repo, "d/gone.txt", "base\n");
        write(&retry_repo, "clean.txt", "base clean\n");
        git_run(&runner, &retry_repo, ["add", "."]);
        git_run(&runner, &retry_repo, ["commit", "-m", "base"]);
        write(&retry_repo, "d/gone.txt", "stash edit\n");
        write(&retry_repo, "clean.txt", "stash clean\n");
        let retry_stash =
            expect_created_stash(create_stash(&runner, &retry_repo, Some("retry")).expect("stash"));
        git_run(&runner, &retry_repo, ["rm", "d/gone.txt"]);
        git_run(&runner, &retry_repo, ["commit", "-m", "delete d/gone"]);
        let applied =
            apply_stash(&runner, &retry_repo, &retry_stash.hash, None, None).expect("apply retry");
        assert!(matches!(applied, ApplyStashResult::Conflicted { .. }));

        let parent_dir = retry_repo.join("d");
        let mut readonly_perms = fs::metadata(&parent_dir).expect("stat d").permissions();
        readonly_perms.set_mode(0o555);
        fs::set_permissions(&parent_dir, readonly_perms).expect("chmod 555 d");

        let fail_res = abort_stash_apply(&runner, &retry_repo, &retry_stash.hash);
        let mut writable_perms = fs::metadata(&parent_dir).expect("stat d").permissions();
        writable_perms.set_mode(0o755);
        fs::set_permissions(&parent_dir, writable_perms).expect("chmod 755 d");
        assert!(fail_res.is_err(), "unlink in read-only dir must fail");

        assert!(
            read_working_copy_status(&runner, &retry_repo)
                .expect("status after failed abort")
                .stash_apply
                .is_some()
        );
        abort_stash_apply(&runner, &retry_repo, &retry_stash.hash)
            .expect("retry abort after fixing permissions");
        assert!(!retry_repo.join("d/gone.txt").exists());
        assert_eq!(read(&retry_repo, "clean.txt"), "base clean\n");
        let final_status = read_working_copy_status(&runner, &retry_repo).expect("final status");
        assert_eq!(final_status.stash_apply, None);
        assert_eq!(final_status.changed_file_count, 0);
    }
}
