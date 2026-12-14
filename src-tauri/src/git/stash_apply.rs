use std::collections::{BTreeSet, HashMap};
use std::ffi::{OsStr, OsString};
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

const MAX_ARG_CHUNK_BYTES: usize = 64 * 1024;

/// Conflicted stash apply that Canopy started and still holds (AC-029, D18).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StashApplyState {
    pub stash_hash: String,
    pub stash_message: String,
}

struct HeldStashApply {
    state: StashApplyState,
    head_oid: String,
    touched_paths: Vec<Vec<u8>>,
}

// In memory only: after a relaunch the conflicts follow AC-089 without a banner (D18).
static HELD_STASH_APPLIES: OnceLock<Mutex<HashMap<PathBuf, HeldStashApply>>> = OnceLock::new();

fn held_applies() -> MutexGuard<'static, HashMap<PathBuf, HeldStashApply>> {
    HELD_STASH_APPLIES
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

fn repo_key(repo_path: &Path) -> PathBuf {
    fs::canonicalize(repo_path).unwrap_or_else(|_| repo_path.to_path_buf())
}

/// Records a stash apply that stopped with conflicts, with every path the
/// stash touched, so Abort can return exactly those paths to `HEAD` (D21).
pub(crate) fn hold_stash_apply(
    repo_path: &Path,
    state: StashApplyState,
    head_oid: String,
    touched_paths: Vec<Vec<u8>>,
) {
    held_applies().insert(
        repo_key(repo_path),
        HeldStashApply {
            state,
            head_oid,
            touched_paths,
        },
    );
}

fn has_conflict_in_touched_paths(held: &HeldStashApply, entries: &[WorkingCopyEntry]) -> bool {
    let touched: BTreeSet<&[u8]> = held.touched_paths.iter().map(Vec::as_slice).collect();
    entries
        .iter()
        .any(|entry| entry.conflicted && touched.contains(entry.path_bytes.as_slice()))
}

/// Returns the held stash apply while one of its files is still conflicted and
/// no other operation runs; otherwise forgets it (AC-083).
pub(crate) fn current_stash_apply(
    repo_path: &Path,
    operation: RepositoryOperation,
    entries: &[WorkingCopyEntry],
) -> Option<StashApplyState> {
    let mut applies = held_applies();
    if applies.is_empty() {
        return None;
    }
    let key = repo_key(repo_path);
    let held = applies.get(&key)?;
    if operation == RepositoryOperation::None && has_conflict_in_touched_paths(held, entries) {
        return Some(held.state.clone());
    }
    applies.remove(&key);
    None
}

fn read_paths_in_head(
    runner: &ProcessRunner,
    repo_path: &Path,
    paths: &[Vec<u8>],
) -> Result<BTreeSet<Vec<u8>>, CommandError> {
    let wanted: BTreeSet<&[u8]> = paths.iter().map(Vec::as_slice).collect();
    let mut found = BTreeSet::new();
    let mut idx = 0usize;
    while idx < paths.len() {
        let mut args: Vec<OsString> = [
            "--literal-pathspecs",
            "ls-tree",
            "-r",
            "-z",
            "--name-only",
            "--full-tree",
            "HEAD",
            "--",
        ]
        .into_iter()
        .map(OsString::from)
        .collect();
        let prefix_len = args.len();
        let mut chunk_bytes = 0usize;
        while idx < paths.len() {
            let next_len = paths[idx].len();
            if args.len() > prefix_len && chunk_bytes + next_len > MAX_ARG_CHUNK_BYTES {
                break;
            }
            chunk_bytes += next_len;
            args.push(OsStr::from_bytes(&paths[idx]).to_os_string());
            idx += 1;
        }
        let output = runner.run_git(repo_path, GitRunMode::Read, &args)?;
        for name in output.stdout.split(|&byte| byte == b'\0') {
            if wanted.contains(name) {
                found.insert(name.to_vec());
            }
        }
    }
    Ok(found)
}

fn ensure_removable_paths(repo_path: &Path, paths: &[Vec<u8>]) -> Result<(), CommandError> {
    for path_bytes in paths {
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
        let full_path = repo_path.join(rel_path);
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

/// Aborts the conflicted stash apply held by Canopy: every path the stash
/// touched returns to `HEAD` in the index and the working tree, paths absent
/// from `HEAD` are removed, other files and the stash stay untouched (AC-082, D21).
pub(crate) fn abort_stash_apply(
    runner: &ProcessRunner,
    repo_path: &Path,
    stash_hash: &str,
) -> Result<(), CommandError> {
    let key = repo_key(repo_path);
    let (expected_head_oid, touched_paths) = {
        let applies = held_applies();
        let Some(held) = applies.get(&key) else {
            return Err(CommandError::internal(
                "No conflicted stash apply started by Canopy is in progress.",
            ));
        };
        if held.state.stash_hash != stash_hash {
            return Err(CommandError::internal(
                "The stash apply in progress changed before Abort started. Reload and confirm again.",
            ));
        }
        (held.head_oid.clone(), held.touched_paths.clone())
    };

    // Reading the status also forgets an apply whose conflicts are all resolved.
    let status = read_working_copy_status(runner, repo_path)?;
    if status.stash_apply.is_none() {
        return Err(CommandError::internal(
            "No conflicted file of this stash apply remains, so the applied changes stay in the working copy.",
        ));
    }
    let head_out = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--verify", "HEAD"],
    )?;
    let current_head = String::from_utf8_lossy(&head_out.stdout).trim().to_owned();
    if current_head != expected_head_oid {
        held_applies().remove(&key);
        return Err(CommandError::internal(
            "HEAD changed since the stash was applied, so aborting is no longer safe.",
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

    let in_head = read_paths_in_head(runner, repo_path, &touched_paths)?;
    let (to_restore, to_remove): (Vec<Vec<u8>>, Vec<Vec<u8>>) = touched_paths
        .into_iter()
        .partition(|path| in_head.contains(path));
    ensure_removable_paths(repo_path, &to_remove)?;

    // Remove paths absent from HEAD first so file/directory replacements clear cleanly.
    if !to_remove.is_empty() {
        run_git_path_chunks(
            runner,
            repo_path,
            &[
                "--literal-pathspecs",
                "rm",
                "--cached",
                "-f",
                "-q",
                "--ignore-unmatch",
                "--",
            ],
            &to_remove,
        )?;
        for path_bytes in &to_remove {
            remove_worktree_file(repo_path, path_bytes)?;
        }
    }
    if !to_restore.is_empty() {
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
            &to_restore,
        )?;
    }

    held_applies().remove(&key);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::stashes::{ApplyStashResult, CreateStashResult, apply_stash, create_stash};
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

    fn expect_created_stash(result: CreateStashResult) -> crate::git::stashes::StashEntry {
        match result {
            CreateStashResult::Created { stash } => Some(stash),
            CreateStashResult::NothingToStash => None,
        }
        .expect("expected a created stash")
    }

    /// Stashes a conflicting edit, an unconflicting edit, a staged new file, an
    /// untracked file and a rename, then applies it onto a diverged `main`.
    fn setup_conflicted_apply(runner: &ProcessRunner, dir: &Path) -> StashApplyState {
        fs::create_dir_all(dir).expect("create repo dir");
        git_run(runner, dir, ["init", "-b", "main"]);
        git_run(runner, dir, ["config", "core.hooksPath", "/dev/null"]);
        git_run(runner, dir, ["config", "commit.gpgsign", "false"]);
        git_run(runner, dir, ["config", "user.name", "Canopy Test"]);
        git_run(runner, dir, ["config", "user.email", "test@example.com"]);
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
        fs::create_dir_all(&repo_dir).expect("create repo dir");
        git_run(&runner, &repo_dir, ["init", "-b", "main"]);
        git_run(
            &runner,
            &repo_dir,
            ["config", "core.hooksPath", "/dev/null"],
        );
        git_run(&runner, &repo_dir, ["config", "commit.gpgsign", "false"]);
        git_run(&runner, &repo_dir, ["config", "user.name", "Canopy Test"]);
        git_run(
            &runner,
            &repo_dir,
            ["config", "user.email", "test@example.com"],
        );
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
}
