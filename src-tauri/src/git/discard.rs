use std::collections::BTreeSet;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::ErrorKind;
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass};
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::git::status::{
    WorkingCopyChangeType, WorkingCopySide, WorkingCopyStatus, read_working_copy_status,
};

const MAX_ARG_CHUNK_BYTES: usize = 64 * 1024;

/// Whether a target to discard is tracked in the index or untracked in the
/// working tree (AC-101, AC-102).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DiscardEntryKind {
    Tracked,
    Untracked,
}

/// One unstaged file requested for discard, carrying raw git path bytes so
/// non-UTF-8 paths round-trip intact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DiscardTarget {
    pub path_bytes: Vec<u8>,
    pub kind: DiscardEntryKind,
}

/// Summary of unstaged changes discarded or skipped (AC-102, AC-103).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[expect(
    clippy::struct_field_names,
    reason = "explicit counts in IPC result payload"
)]
pub struct DiscardUnstagedResult {
    pub restored_tracked_count: u32,
    pub deleted_untracked_count: u32,
    pub skipped_conflicted_count: u32,
}

struct PlannedDiscard {
    tracked_to_restore: Vec<Vec<u8>>,
    untracked_to_delete: Vec<Vec<u8>>,
    skipped_conflicted_count: u32,
}

/// Discards unstaged changes for `targets` inside `repo_path`:
/// - tracked files return to their index version (`git restore --worktree`),
/// - untracked files are removed via `git clean -f -d` and empty parent
///   directories left behind are pruned,
/// - conflicted, ignored, and untargeted files are left untouched.
pub(crate) fn discard_unstaged_changes(
    runner: &ProcessRunner,
    repo_path: &Path,
    targets: &[DiscardTarget],
) -> Result<DiscardUnstagedResult, CommandError> {
    if targets.is_empty() {
        return Ok(DiscardUnstagedResult {
            restored_tracked_count: 0,
            deleted_untracked_count: 0,
            skipped_conflicted_count: 0,
        });
    }

    let unique_targets = validate_and_dedup_targets(targets)?;
    let status = read_working_copy_status(runner, repo_path)?;
    let planned = classify_discard_targets(&status, unique_targets)?;

    // Check all safety guards before mutating anything on disk.
    let untracked_set: BTreeSet<&[u8]> = planned
        .untracked_to_delete
        .iter()
        .map(Vec::as_slice)
        .collect();
    ensure_no_untracked_directory_targets(repo_path, &planned.untracked_to_delete)?;
    ensure_no_gitlink_targets(runner, repo_path, &planned.tracked_to_restore)?;
    ensure_no_restore_path_collisions(repo_path, &planned.tracked_to_restore, &untracked_set)?;
    if !planned.tracked_to_restore.is_empty()
        && let Some(lock_path) = runner.detect_index_lock(repo_path)
    {
        return Err(CommandError::from_git_failure(
            "git restore --worktree".to_owned(),
            None,
            b"",
            b"",
            FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            },
        ));
    }

    // Clean confirmed untracked files before restoring tracked files (such as
    // `.gitignore`) so restoring ignore rules cannot hide confirmed targets.
    if !planned.untracked_to_delete.is_empty() {
        run_git_path_chunks(
            runner,
            repo_path,
            &["--literal-pathspecs", "clean", "-f", "-d", "--"],
            &planned.untracked_to_delete,
        )?;
        for path_bytes in &planned.untracked_to_delete {
            remove_empty_parent_dirs(repo_path, Path::new(OsStr::from_bytes(path_bytes)))?;
        }
    }

    if !planned.tracked_to_restore.is_empty() {
        run_git_path_chunks(
            runner,
            repo_path,
            &[
                "-c",
                "submodule.recurse=false",
                "--literal-pathspecs",
                "restore",
                "--worktree",
                "--",
            ],
            &planned.tracked_to_restore,
        )?;
    }

    Ok(DiscardUnstagedResult {
        restored_tracked_count: u32::try_from(planned.tracked_to_restore.len()).unwrap_or(u32::MAX),
        deleted_untracked_count: u32::try_from(planned.untracked_to_delete.len())
            .unwrap_or(u32::MAX),
        skipped_conflicted_count: planned.skipped_conflicted_count,
    })
}

fn classify_discard_targets(
    status: &WorkingCopyStatus,
    unique_targets: Vec<DiscardTarget>,
) -> Result<PlannedDiscard, CommandError> {
    let mut conflicted = BTreeSet::new();
    let mut tracked_unstaged = BTreeSet::new();
    let mut untracked = BTreeSet::new();
    let mut unsupported_renames = BTreeSet::new();
    for entry in &status.entries {
        if entry.conflicted || entry.change_type == WorkingCopyChangeType::Conflicted {
            conflicted.insert(entry.path_bytes.clone());
        } else if entry.side == WorkingCopySide::Unstaged {
            if entry.change_type == WorkingCopyChangeType::Untracked {
                untracked.insert(entry.path_bytes.clone());
            } else if matches!(
                entry.change_type,
                WorkingCopyChangeType::Renamed | WorkingCopyChangeType::Copied
            ) || entry.old_path_bytes.is_some()
            {
                unsupported_renames.insert(entry.path_bytes.clone());
            } else {
                tracked_unstaged.insert(entry.path_bytes.clone());
            }
        }
    }

    let mut tracked_to_restore: Vec<Vec<u8>> = Vec::new();
    let mut untracked_to_delete: Vec<Vec<u8>> = Vec::new();
    let mut skipped_conflicted_count = 0u32;

    for target in unique_targets {
        if conflicted.contains(&target.path_bytes) {
            skipped_conflicted_count = skipped_conflicted_count.saturating_add(1);
            continue;
        }
        if unsupported_renames.contains(&target.path_bytes) {
            return Err(CommandError::internal(format!(
                "Working copy state changed for `{}`: unstaged renames and copies cannot be discarded individually.",
                String::from_utf8_lossy(&target.path_bytes)
            )));
        }
        match target.kind {
            DiscardEntryKind::Tracked => {
                if tracked_unstaged.contains(&target.path_bytes) {
                    tracked_to_restore.push(target.path_bytes);
                } else if untracked.contains(&target.path_bytes) {
                    return Err(CommandError::internal(format!(
                        "Working copy state changed for `{}`: it is now untracked. Review the updated file list and confirm again.",
                        String::from_utf8_lossy(&target.path_bytes)
                    )));
                }
            }
            DiscardEntryKind::Untracked => {
                if untracked.contains(&target.path_bytes) {
                    untracked_to_delete.push(target.path_bytes);
                } else if tracked_unstaged.contains(&target.path_bytes) {
                    return Err(CommandError::internal(format!(
                        "Working copy state changed for `{}`: it is now tracked. Review the updated file list and confirm again.",
                        String::from_utf8_lossy(&target.path_bytes)
                    )));
                }
            }
        }
    }

    Ok(PlannedDiscard {
        tracked_to_restore,
        untracked_to_delete,
        skipped_conflicted_count,
    })
}

fn validate_and_dedup_targets(
    targets: &[DiscardTarget],
) -> Result<Vec<DiscardTarget>, CommandError> {
    let mut unique: Vec<DiscardTarget> = Vec::with_capacity(targets.len());
    let mut seen_kinds = std::collections::BTreeMap::<Vec<u8>, DiscardEntryKind>::new();

    for target in targets {
        validate_relative_repo_path(&target.path_bytes)?;
        if let Some(&existing_kind) = seen_kinds.get(&target.path_bytes) {
            if existing_kind != target.kind {
                return Err(CommandError::internal(format!(
                    "Conflicting discard target kinds for `{}`.",
                    String::from_utf8_lossy(&target.path_bytes)
                )));
            }
            continue;
        }
        seen_kinds.insert(target.path_bytes.clone(), target.kind);
        unique.push(target.clone());
    }

    Ok(unique)
}

fn validate_relative_repo_path(path_bytes: &[u8]) -> Result<(), CommandError> {
    if path_bytes.is_empty() {
        return Err(CommandError::internal(
            "Discard target path cannot be empty.",
        ));
    }
    if path_bytes.contains(&0u8) {
        return Err(CommandError::internal(
            "Discard target path cannot contain NUL bytes.",
        ));
    }
    if path_bytes.ends_with(b"/") {
        return Err(CommandError::internal(format!(
            "Directory or embedded repository `{}` cannot be discarded.",
            String::from_utf8_lossy(path_bytes)
        )));
    }

    let path = Path::new(OsStr::from_bytes(path_bytes));
    let mut components = path.components();
    let Some(first) = components.next() else {
        return Err(CommandError::internal(
            "Discard target path cannot be empty.",
        ));
    };
    if !matches!(first, Component::Normal(_))
        || first
            .as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(".git")
    {
        return Err(CommandError::internal(format!(
            "Invalid discard target path `{}`.",
            String::from_utf8_lossy(path_bytes)
        )));
    }
    for component in components {
        if !matches!(component, Component::Normal(_)) {
            return Err(CommandError::internal(format!(
                "Invalid discard target path `{}`.",
                String::from_utf8_lossy(path_bytes)
            )));
        }
    }

    Ok(())
}

fn ensure_no_untracked_directory_targets(
    repo_path: &Path,
    paths: &[Vec<u8>],
) -> Result<(), CommandError> {
    for path_bytes in paths {
        let rel_path = Path::new(OsStr::from_bytes(path_bytes));
        let full_path = repo_path.join(rel_path);
        match fs::symlink_metadata(&full_path) {
            Ok(meta) if meta.file_type().is_dir() => {
                return Err(CommandError::internal(format!(
                    "Cannot discard directory or embedded repository `{}`.",
                    String::from_utf8_lossy(path_bytes)
                )));
            }
            Ok(_) => {}
            Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
            Err(err) => {
                return Err(CommandError::internal(format!(
                    "Failed to inspect `{}` before discard: {err}",
                    full_path.display()
                )));
            }
        }
    }
    Ok(())
}

fn ensure_no_restore_path_collisions(
    repo_path: &Path,
    paths: &[Vec<u8>],
    planned_untracked_deletions: &BTreeSet<&[u8]>,
) -> Result<(), CommandError> {
    for path_bytes in paths {
        let rel_path = Path::new(OsStr::from_bytes(path_bytes));
        let full_path = repo_path.join(rel_path);
        match fs::symlink_metadata(&full_path) {
            Ok(meta) if meta.file_type().is_dir() => {
                return Err(CommandError::internal(format!(
                    "Cannot restore `{}` because a directory exists at that path.",
                    String::from_utf8_lossy(path_bytes)
                )));
            }
            Ok(_) => {}
            Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
            Err(err) => {
                return Err(CommandError::internal(format!(
                    "Failed to inspect `{}` before restore: {err}",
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
            match fs::symlink_metadata(&full_dir) {
                Ok(meta)
                    if !meta.file_type().is_dir()
                        && !planned_untracked_deletions
                            .contains(rel_dir.as_os_str().as_bytes()) =>
                {
                    return Err(CommandError::internal(format!(
                        "Cannot restore `{}` because `{}` is not a directory.",
                        String::from_utf8_lossy(path_bytes),
                        rel_dir.display()
                    )));
                }
                Ok(_) => {}
                Err(err)
                    if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
                Err(err) => {
                    return Err(CommandError::internal(format!(
                        "Failed to inspect `{}` before restore: {err}",
                        full_dir.display()
                    )));
                }
            }
            ancestor = rel_dir.parent();
        }
    }
    Ok(())
}

fn ensure_no_gitlink_targets(
    runner: &ProcessRunner,
    repo_path: &Path,
    paths: &[Vec<u8>],
) -> Result<(), CommandError> {
    if paths.is_empty() {
        return Ok(());
    }
    let mut idx = 0usize;
    while idx < paths.len() {
        let mut chunk_bytes = 0usize;
        let mut args = vec![
            OsString::from("--literal-pathspecs"),
            OsString::from("ls-files"),
            OsString::from("--stage"),
            OsString::from("-z"),
            OsString::from("--"),
        ];
        while idx < paths.len() {
            let next_len = paths[idx].len();
            if args.len() > 5 && chunk_bytes + next_len > MAX_ARG_CHUNK_BYTES {
                break;
            }
            chunk_bytes += next_len;
            args.push(OsStr::from_bytes(&paths[idx]).to_os_string());
            idx += 1;
        }
        let output = runner.run_git(repo_path, GitRunMode::Read, args)?;
        for record in output.stdout.split(|&byte| byte == b'\0') {
            if record.is_empty() {
                continue;
            }
            if record.starts_with(b"160000 ") {
                let path_part = record
                    .splitn(2, |&byte| byte == b'\t')
                    .nth(1)
                    .unwrap_or(record);
                return Err(CommandError::internal(format!(
                    "Submodule `{}` cannot be discarded from Canopy.",
                    String::from_utf8_lossy(path_part)
                )));
            }
        }
    }
    Ok(())
}

pub(crate) fn run_git_path_chunks(
    runner: &ProcessRunner,
    repo_path: &Path,
    prefix_args: &[&str],
    paths: &[Vec<u8>],
) -> Result<(), CommandError> {
    let mut idx = 0usize;
    while idx < paths.len() {
        let mut chunk_bytes = 0usize;
        let mut args: Vec<OsString> = prefix_args.iter().map(OsString::from).collect();
        while idx < paths.len() {
            let next_len = paths[idx].len();
            if args.len() > prefix_args.len() && chunk_bytes + next_len > MAX_ARG_CHUNK_BYTES {
                break;
            }
            chunk_bytes += next_len;
            args.push(OsStr::from_bytes(&paths[idx]).to_os_string());
            idx += 1;
        }
        runner.run_git(repo_path, GitRunMode::Mutation, args)?;
    }
    Ok(())
}

pub(crate) fn remove_empty_parent_dirs(
    repo_path: &Path,
    rel_file_path: &Path,
) -> Result<(), CommandError> {
    let mut current = rel_file_path.parent();
    while let Some(rel_dir) = current {
        if rel_dir.as_os_str().is_empty() {
            break;
        }
        let full_dir = repo_path.join(rel_dir);
        match fs::symlink_metadata(&full_dir) {
            Ok(meta) => {
                if !meta.file_type().is_dir() {
                    break;
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {
                current = rel_dir.parent();
                continue;
            }
            Err(err) => {
                return Err(CommandError::internal(format!(
                    "Failed to inspect directory `{}`: {err}",
                    full_dir.display()
                )));
            }
        }

        match fs::remove_dir(&full_dir) {
            Ok(()) => {
                current = rel_dir.parent();
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {
                current = rel_dir.parent();
            }
            Err(err) if err.kind() == ErrorKind::DirectoryNotEmpty => break,
            Err(err) => {
                return Err(CommandError::internal(format!(
                    "Failed to remove empty directory `{}`: {err}",
                    full_dir.display()
                )));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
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

    fn commit_file(runner: &ProcessRunner, dir: &Path, rel: &str, content: &str, message: &str) {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&path, content).expect("write file");
        git_run(runner, dir, ["--literal-pathspecs", "add", "--", rel]);
        git_run(runner, dir, ["commit", "-m", message]);
    }

    fn target(path: &str, kind: DiscardEntryKind) -> DiscardTarget {
        DiscardTarget {
            path_bytes: path.as_bytes().to_vec(),
            kind,
        }
    }

    #[test]
    fn integration_discards_modified_partly_staged_and_deleted_tracked_files() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "plain.txt", "head plain\n", "c1");
        commit_file(&runner, &repo_dir, "partly.txt", "head partly\n", "c2");
        commit_file(&runner, &repo_dir, "nested/gone.txt", "keep me\n", "c3");
        commit_file(&runner, &repo_dir, "untouched.txt", "original\n", "c4");

        // Plain unstaged modification.
        fs::write(repo_dir.join("plain.txt"), "dirty plain\n").expect("modify plain");

        // Partly staged (MM): index has "staged partly\n", worktree has "unstaged partly\n".
        fs::write(repo_dir.join("partly.txt"), "staged partly\n").expect("stage partly");
        git_run(&runner, &repo_dir, ["add", "partly.txt"]);
        fs::write(repo_dir.join("partly.txt"), "unstaged partly\n").expect("dirty partly");

        // Staged addition with further unstaged modification (AM).
        fs::write(repo_dir.join("added_mod.txt"), "staged add\n").expect("write added_mod");
        git_run(&runner, &repo_dir, ["add", "added_mod.txt"]);
        fs::write(repo_dir.join("added_mod.txt"), "unstaged after add\n").expect("dirty added_mod");

        // Staged addition with unstaged deletion (AD).
        fs::write(repo_dir.join("added_del.txt"), "staged add del\n").expect("write added_del");
        git_run(&runner, &repo_dir, ["add", "added_del.txt"]);
        fs::remove_file(repo_dir.join("added_del.txt")).expect("delete added_del");

        // Unstaged deletion including its parent directory.
        fs::remove_dir_all(repo_dir.join("nested")).expect("remove nested dir");

        // Untargeted dirty file must stay untouched.
        fs::write(repo_dir.join("untouched.txt"), "still dirty\n").expect("modify untouched");

        let result = discard_unstaged_changes(
            &runner,
            &repo_dir,
            &[
                target("plain.txt", DiscardEntryKind::Tracked),
                target("partly.txt", DiscardEntryKind::Tracked),
                target("added_mod.txt", DiscardEntryKind::Tracked),
                target("added_del.txt", DiscardEntryKind::Tracked),
                target("nested/gone.txt", DiscardEntryKind::Tracked),
            ],
        )
        .expect("discard succeeds");

        assert_eq!(
            result,
            DiscardUnstagedResult {
                restored_tracked_count: 5,
                deleted_untracked_count: 0,
                skipped_conflicted_count: 0,
            }
        );

        assert_eq!(
            fs::read_to_string(repo_dir.join("plain.txt")).expect("read plain"),
            "head plain\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("partly.txt")).expect("read partly"),
            "staged partly\n"
        );
        assert_eq!(
            git_run(&runner, &repo_dir, ["show", ":partly.txt"]),
            "staged partly"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("added_mod.txt")).expect("read added_mod"),
            "staged add\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("added_del.txt")).expect("read added_del"),
            "staged add del\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("nested/gone.txt")).expect("read gone"),
            "keep me\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("untouched.txt")).expect("read untouched"),
            "still dirty\n"
        );
    }

    #[test]
    fn integration_deletes_untracked_files_and_empty_dirs_while_leaving_ignored_and_other_files() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(
            &runner,
            &repo_dir,
            ".gitignore",
            "*.ignored\nignored-dir/\n",
            "gitignore",
        );

        // Untracked file in a new nested directory -> both file and directories removed.
        fs::create_dir_all(repo_dir.join("new-dir/sub")).expect("mkdir new-dir");
        fs::write(repo_dir.join("new-dir/sub/note.txt"), "discard me\n").expect("write note");

        // Mixed directory holding an untracked file and an ignored file.
        fs::create_dir_all(repo_dir.join("mixed")).expect("mkdir mixed");
        fs::write(repo_dir.join("mixed/temp.txt"), "remove\n").expect("write mixed temp");
        fs::write(repo_dir.join("mixed/keep.ignored"), "ignored\n").expect("write mixed ignored");

        // Ignored file inside ignored-dir and another untracked file not targeted.
        fs::create_dir_all(repo_dir.join("ignored-dir")).expect("mkdir ignored-dir");
        fs::write(repo_dir.join("ignored-dir/secret.txt"), "secret\n").expect("write secret");
        fs::write(repo_dir.join("other-untracked.txt"), "keep\n").expect("write other");

        // Staged deletion (D.) + recreated untracked file at the same path.
        commit_file(
            &runner,
            &repo_dir,
            "recreated.txt",
            "committed\n",
            "add recreated",
        );
        git_run(&runner, &repo_dir, ["rm", "recreated.txt"]);
        fs::write(repo_dir.join("recreated.txt"), "untracked again\n").expect("write recreated");

        let result = discard_unstaged_changes(
            &runner,
            &repo_dir,
            &[
                target("new-dir/sub/note.txt", DiscardEntryKind::Untracked),
                target("mixed/temp.txt", DiscardEntryKind::Untracked),
                target("ignored-dir/secret.txt", DiscardEntryKind::Untracked),
                target("mixed/keep.ignored", DiscardEntryKind::Untracked),
                target("recreated.txt", DiscardEntryKind::Untracked),
            ],
        )
        .expect("discard untracked succeeds");

        assert_eq!(
            result,
            DiscardUnstagedResult {
                restored_tracked_count: 0,
                deleted_untracked_count: 3,
                skipped_conflicted_count: 0,
            }
        );

        assert!(!repo_dir.join("new-dir").exists());
        assert!(!repo_dir.join("mixed/temp.txt").exists());
        assert!(repo_dir.join("mixed/keep.ignored").exists());
        assert!(repo_dir.join("ignored-dir/secret.txt").exists());
        assert!(repo_dir.join("other-untracked.txt").exists());
        assert!(!repo_dir.join("recreated.txt").exists());
        // Staged deletion of recreated.txt must still be in index.
        let status = read_working_copy_status(&runner, &repo_dir).expect("status");
        assert!(status.entries.iter().any(|e| {
            e.path == "recreated.txt"
                && e.side == WorkingCopySide::Staged
                && e.change_type == WorkingCopyChangeType::Deleted
        }));
    }

    #[test]
    fn integration_skips_conflicted_files_and_handles_special_filenames() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "shared.txt", "base\n", "base");
        commit_file(
            &runner,
            &repo_dir,
            "routes/[id].ts",
            "orig id\n",
            "id route",
        );
        commit_file(&runner, &repo_dir, "routes/i.ts", "orig i\n", "i route");
        commit_file(&runner, &repo_dir, "-dash file.txt", "orig dash\n", "dash");

        git_run(&runner, &repo_dir, ["checkout", "-b", "topic"]);
        commit_file(&runner, &repo_dir, "shared.txt", "topic\n", "topic");
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "shared.txt", "main\n", "main");

        let merge = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("run merge");
        assert!(!merge.success);
        let conflicted_before =
            fs::read_to_string(repo_dir.join("shared.txt")).expect("read shared");

        fs::write(repo_dir.join("routes/[id].ts"), "dirty id\n").expect("dirty id");
        fs::write(repo_dir.join("routes/i.ts"), "dirty i\n").expect("dirty i");
        fs::write(repo_dir.join("-dash file.txt"), "dirty dash\n").expect("dirty dash");
        fs::write(repo_dir.join("-untracked.txt"), "temp\n").expect("write untracked");

        let result = discard_unstaged_changes(
            &runner,
            &repo_dir,
            &[
                target("shared.txt", DiscardEntryKind::Tracked),
                target("routes/[id].ts", DiscardEntryKind::Tracked),
                target("-dash file.txt", DiscardEntryKind::Tracked),
                target("-untracked.txt", DiscardEntryKind::Untracked),
            ],
        )
        .expect("discard succeeds");

        assert_eq!(
            result,
            DiscardUnstagedResult {
                restored_tracked_count: 2,
                deleted_untracked_count: 1,
                skipped_conflicted_count: 1,
            }
        );

        assert_eq!(
            fs::read_to_string(repo_dir.join("shared.txt")).expect("read shared after"),
            conflicted_before
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("routes/[id].ts")).expect("read id"),
            "orig id\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("routes/i.ts")).expect("read i"),
            "dirty i\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("-dash file.txt")).expect("read dash"),
            "orig dash\n"
        );
        assert!(!repo_dir.join("-untracked.txt").exists());
    }

    #[test]
    fn rejects_invalid_paths_and_toctou_kind_mismatches_before_mutating() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);
        commit_file(&runner, &repo_dir, "tracked.txt", "hello\n", "init");
        fs::write(repo_dir.join("tracked.txt"), "dirty\n").expect("dirty");
        fs::write(repo_dir.join("untracked.txt"), "new\n").expect("untracked");

        for invalid in [
            b"".as_slice(),
            b"bad\0path",
            b"../escape.txt",
            b"/abs.txt",
            b".git/config",
            b".GIT/HEAD",
            b"a/../b",
        ] {
            let err = discard_unstaged_changes(
                &runner,
                &repo_dir,
                &[DiscardTarget {
                    path_bytes: invalid.to_vec(),
                    kind: DiscardEntryKind::Untracked,
                }],
            )
            .expect_err("invalid path must fail");
            assert!(
                err.message.contains("Invalid")
                    || err.message.contains("empty")
                    || err.message.contains("NUL")
            );
        }

        // Passing Tracked for an untracked file must fail before modifying anything.
        let err = discard_unstaged_changes(
            &runner,
            &repo_dir,
            &[
                target("tracked.txt", DiscardEntryKind::Tracked),
                target("untracked.txt", DiscardEntryKind::Tracked),
            ],
        )
        .expect_err("kind mismatch must fail");
        assert!(err.message.contains("now untracked"));
        assert_eq!(
            fs::read_to_string(repo_dir.join("tracked.txt")).expect("tracked untouched"),
            "dirty\n"
        );
        assert!(repo_dir.join("untracked.txt").exists());
    }

    #[test]
    fn rejects_directory_and_ancestor_collisions_before_restore() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(
            &runner,
            &repo_dir,
            "file_to_dir.txt",
            "orig\n",
            "add file_to_dir",
        );
        commit_file(
            &runner,
            &repo_dir,
            "dir/child.txt",
            "child\n",
            "add dir child",
        );

        // 1. Tracked file replaced by a directory containing an ignored/unselected file -> refused.
        fs::remove_file(repo_dir.join("file_to_dir.txt")).expect("remove file_to_dir");
        fs::create_dir_all(repo_dir.join("file_to_dir.txt")).expect("mkdir file_to_dir");
        fs::write(
            repo_dir.join("file_to_dir.txt/keep.ignored"),
            "do not lose\n",
        )
        .expect("write inside replacement dir");
        let dir_err = discard_unstaged_changes(
            &runner,
            &repo_dir,
            &[target("file_to_dir.txt", DiscardEntryKind::Tracked)],
        )
        .expect_err("directory collision must fail");
        assert!(dir_err.message.contains("directory exists"));
        assert!(repo_dir.join("file_to_dir.txt/keep.ignored").exists());

        // 2. Ancestor directory replaced by a regular file -> refused.
        fs::remove_dir_all(repo_dir.join("dir")).expect("remove dir");
        fs::write(repo_dir.join("dir"), "unselected file\n").expect("write file over dir");
        let anc_err = discard_unstaged_changes(
            &runner,
            &repo_dir,
            &[target("dir/child.txt", DiscardEntryKind::Tracked)],
        )
        .expect_err("non-directory ancestor must fail");
        assert!(anc_err.message.contains("is not a directory"));
        assert_eq!(
            fs::read_to_string(repo_dir.join("dir")).expect("read dir file"),
            "unselected file\n"
        );
    }

    #[test]
    fn cleans_confirmed_untracked_files_before_restoring_gitignore() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, ".gitignore", "*.ignored\n", "gitignore");
        fs::write(repo_dir.join(".gitignore"), "").expect("clear gitignore");
        fs::write(repo_dir.join("temp.ignored"), "should be deleted\n").expect("write temp");

        let batch_res = discard_unstaged_changes(
            &runner,
            &repo_dir,
            &[
                target(".gitignore", DiscardEntryKind::Tracked),
                target("temp.ignored", DiscardEntryKind::Untracked),
            ],
        )
        .expect("batch discard succeeds");
        assert_eq!(
            batch_res,
            DiscardUnstagedResult {
                restored_tracked_count: 1,
                deleted_untracked_count: 1,
                skipped_conflicted_count: 0,
            }
        );
        assert!(!repo_dir.join("temp.ignored").exists());
        assert_eq!(
            fs::read_to_string(repo_dir.join(".gitignore")).expect("read gitignore"),
            "*.ignored\n"
        );
    }

    #[test]
    fn rejects_embedded_repos_and_submodules() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);
        commit_file(&runner, &repo_dir, "root.txt", "root\n", "root");

        // Embedded repository directory cannot be discarded.
        let embedded_dir = repo_dir.join("nested_repo");
        init_repo(&runner, &embedded_dir);
        let embed_err = discard_unstaged_changes(
            &runner,
            &repo_dir,
            &[target("nested_repo/", DiscardEntryKind::Untracked)],
        )
        .expect_err("embedded repo trailing slash must fail");
        assert!(embed_err.message.contains("embedded repository"));
        assert!(embedded_dir.join(".git").exists());

        // Gitlink / submodule target is rejected before restore.
        commit_file(&runner, &embedded_dir, "README.md", "sub\n", "sub init");
        let sub_commit = git_run(&runner, &embedded_dir, ["rev-parse", "HEAD"]);
        git_run(
            &runner,
            &repo_dir,
            [
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("160000,{sub_commit},nested_repo"),
            ],
        );
        git_run(&runner, &repo_dir, ["commit", "-m", "add gitlink"]);
        commit_file(&runner, &embedded_dir, "second.txt", "2\n", "sub second");
        let sub_err = discard_unstaged_changes(
            &runner,
            &repo_dir,
            &[target("nested_repo", DiscardEntryKind::Tracked)],
        )
        .expect_err("gitlink must be rejected");
        assert!(sub_err.message.contains("Submodule"));
    }

    #[test]
    fn preserves_untracked_when_index_locked_and_allows_blocking_untracked_ancestor_in_same_batch()
    {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "dir/child.txt", "child\n", "add child");
        fs::remove_dir_all(repo_dir.join("dir")).expect("remove dir");
        fs::write(repo_dir.join("dir"), "blocking untracked\n").expect("write blocking file");

        // Holding index.lock must preserve the untracked file in a mixed discard.
        let lock_path = repo_dir.join(".git/index.lock");
        fs::write(&lock_path, "locked").expect("create index.lock");
        let lock_err = discard_unstaged_changes(
            &runner,
            &repo_dir,
            &[
                target("dir", DiscardEntryKind::Untracked),
                target("dir/child.txt", DiscardEntryKind::Tracked),
            ],
        )
        .expect_err("index.lock must block mixed discard before clean");
        assert!(matches!(
            lock_err.failure_class,
            FailureClass::IndexLocked { .. }
        ));
        assert!(repo_dir.join("dir").is_file());
        fs::remove_file(&lock_path).expect("remove index.lock");

        // Once unlocked, selecting both the blocking untracked file and the tracked child succeeds.
        let res = discard_unstaged_changes(
            &runner,
            &repo_dir,
            &[
                target("dir", DiscardEntryKind::Untracked),
                target("dir/child.txt", DiscardEntryKind::Tracked),
            ],
        )
        .expect("batch with blocking untracked ancestor succeeds");
        assert_eq!(
            res,
            DiscardUnstagedResult {
                restored_tracked_count: 1,
                deleted_untracked_count: 1,
                skipped_conflicted_count: 0,
            }
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("dir/child.txt")).expect("read restored child"),
            "child\n"
        );
    }
}
