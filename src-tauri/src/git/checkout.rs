use std::cell::OnceCell;
use std::collections::{BTreeSet, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::branches::{BranchNameValidation, validate_new_local_branch_name};
use crate::git::error::{CommandError, FailureClass};
use crate::git::history::is_valid_commit_oid;
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::git::stashes::{self, CreateStashResult, StashEntry};
use crate::git::status::{RepositoryOperation, WorkingCopyStatus, read_working_copy_status};
use crate::git::worktrees::read_worktrees;

const PATHSPEC_CHUNK_SIZE: usize = 200;

/// Target branch for switching the current working copy (AC-031, AC-032).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CheckoutTarget {
    #[serde(rename_all = "camelCase")]
    Local { branch: String },
    #[serde(rename_all = "camelCase")]
    Remote { remote: String, branch: String },
}

impl CheckoutTarget {
    fn validate(&self) -> Result<(), CommandError> {
        match self {
            Self::Local { branch } => validate_ref_token("Branch name", branch),
            Self::Remote { remote, branch } => {
                validate_ref_token("Remote name", remote)?;
                validate_ref_token("Branch name", branch)
            }
        }
    }

    fn local_branch_name(&self) -> &str {
        match self {
            Self::Local { branch } | Self::Remote { branch, .. } => branch,
        }
    }

    pub(crate) fn display_label(&self) -> String {
        match self {
            Self::Local { branch } => branch.clone(),
            Self::Remote { remote, branch } => format!("{remote}/{branch}"),
        }
    }

    fn created_tracking(&self) -> Option<String> {
        match self {
            Self::Local { .. } => None,
            Self::Remote { remote, branch } => Some(format!("{remote}/{branch}")),
        }
    }

    fn target_commit_spec(&self) -> String {
        match self {
            Self::Local { branch } => format!("refs/heads/{branch}^{{commit}}"),
            Self::Remote { remote, branch } => {
                format!("refs/remotes/{remote}/{branch}^{{commit}}")
            }
        }
    }
}

/// Outcome of a successful branch checkout (AC-031, AC-032).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutBranchResult {
    pub branch: String,
    pub created_tracking: Option<String>,
    pub hook_error: Option<CommandError>,
}

/// Outcome of "Stash and switch" (AC-033, AC-096).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StashAndSwitchResult {
    #[serde(rename_all = "camelCase")]
    Switched {
        branch: String,
        created_tracking: Option<String>,
        stash: Option<StashEntry>,
        hook_error: Option<CommandError>,
    },
    #[serde(rename_all = "camelCase")]
    SwitchFailedAfterStash {
        branch: String,
        stash: StashEntry,
        error: CommandError,
    },
}

fn validate_ref_token(label: &str, value: &str) -> Result<(), CommandError> {
    if value.is_empty() {
        return Err(CommandError::internal(format!("{label} cannot be empty.")));
    }
    if value.starts_with('-') {
        return Err(CommandError::internal(format!(
            "{label} cannot start with '-'."
        )));
    }
    if value.contains('\0') {
        return Err(CommandError::internal(format!(
            "{label} cannot contain NUL bytes."
        )));
    }
    Ok(())
}

fn trim_trailing_slashes(path: &[u8]) -> &[u8] {
    let mut end = path.len();
    while end > 0 && path[end - 1] == b'/' {
        end -= 1;
    }
    &path[..end]
}

fn collect_changed_paths_and_ancestors(
    status: &WorkingCopyStatus,
) -> (Vec<Vec<u8>>, BTreeSet<Vec<u8>>) {
    let mut paths = BTreeSet::new();
    for entry in &status.entries {
        let primary = trim_trailing_slashes(&entry.path_bytes);
        if !primary.is_empty() {
            paths.insert(primary.to_vec());
        }
        if let Some(old_bytes) = &entry.old_path_bytes {
            let old_trimmed = trim_trailing_slashes(old_bytes);
            if !old_trimmed.is_empty() {
                paths.insert(old_trimmed.to_vec());
            }
        }
    }

    let mut ancestors = BTreeSet::new();
    for path in &paths {
        let mut slice = path.as_slice();
        while let Some(slash_idx) = slice.iter().rposition(|&byte| byte == b'/') {
            slice = &slice[..slash_idx];
            if !slice.is_empty() {
                ancestors.insert(slice.to_vec());
            }
        }
    }

    (paths.into_iter().collect(), ancestors)
}

fn diff_hits_any_path(
    runner: &ProcessRunner,
    repo_path: &Path,
    head_commit: &str,
    target_commit: &str,
    pathspecs: &[Vec<u8>],
    exact_filter: Option<&BTreeSet<Vec<u8>>>,
) -> bool {
    for chunk in pathspecs.chunks(PATHSPEC_CHUNK_SIZE) {
        let mut args: Vec<OsString> = Vec::with_capacity(9 + chunk.len());
        args.push("--literal-pathspecs".into());
        args.push("diff".into());
        args.push("--no-renames".into());
        args.push("--name-only".into());
        args.push("-z".into());
        args.push(head_commit.into());
        args.push(target_commit.into());
        args.push("--".into());
        for path in chunk {
            args.push(OsStr::from_bytes(path).to_os_string());
        }

        let Ok(output) = runner.run_git_output(repo_path, GitRunMode::Read, &args) else {
            continue;
        };
        if !output.success || output.stdout.is_empty() {
            continue;
        }
        match exact_filter {
            None => {
                if output.stdout.split(|&b| b == b'\0').any(|p| !p.is_empty()) {
                    return true;
                }
            }
            Some(expected) => {
                if output
                    .stdout
                    .split(|&b| b == b'\0')
                    .any(|p| !p.is_empty() && expected.contains(p))
                {
                    return true;
                }
            }
        }
    }
    false
}

/// Folds path bytes for case-insensitive lookup; chaining `to_uppercase()` -> `to_lowercase()`
/// unifies Unicode full case-folding forms such as `Σ`, `σ`, and `ς`.
fn fold_path_ignore_case(path: &[u8]) -> Vec<u8> {
    if path.is_ascii() {
        return path.iter().map(u8::to_ascii_lowercase).collect();
    }
    let Ok(text) = std::str::from_utf8(path) else {
        return path.iter().map(u8::to_ascii_lowercase).collect();
    };
    let mut folded = String::with_capacity(text.len());
    for ch in text.chars() {
        for upper in ch.to_uppercase() {
            for lower in upper.to_lowercase() {
                folded.push(lower);
            }
        }
    }
    folded.into_bytes()
}

type InodePair = (u64, u64);

fn path_inode(repo_path: &Path, relative_bytes: &[u8]) -> Option<InodePair> {
    let meta = fs::symlink_metadata(repo_path.join(OsStr::from_bytes(relative_bytes))).ok()?;
    Some((meta.dev(), meta.ino()))
}

struct IgnoreCaseChangedIndex<'a> {
    repo_path: &'a Path,
    raw_paths: &'a [Vec<u8>],
    raw_ancestors: &'a BTreeSet<Vec<u8>>,
    folded_exact: HashSet<Vec<u8>>,
    folded_ancestors: HashSet<Vec<u8>>,
    inodes: OnceCell<(HashSet<InodePair>, HashSet<InodePair>)>,
}

impl<'a> IgnoreCaseChangedIndex<'a> {
    fn new(
        repo_path: &'a Path,
        raw_paths: &'a [Vec<u8>],
        raw_ancestors: &'a BTreeSet<Vec<u8>>,
    ) -> Self {
        let folded_exact = raw_paths
            .iter()
            .map(|path| fold_path_ignore_case(path))
            .collect();
        let folded_ancestors = raw_ancestors
            .iter()
            .map(|ancestor| fold_path_ignore_case(ancestor))
            .collect();
        Self {
            repo_path,
            raw_paths,
            raw_ancestors,
            folded_exact,
            folded_ancestors,
            inodes: OnceCell::new(),
        }
    }

    fn matches_folded(&self, target_path: &[u8]) -> bool {
        let folded = fold_path_ignore_case(target_path);
        if self.folded_exact.contains(&folded) || self.folded_ancestors.contains(&folded) {
            return true;
        }
        let mut slice = folded.as_slice();
        while let Some(slash_idx) = slice.iter().rposition(|&byte| byte == b'/') {
            slice = &slice[..slash_idx];
            if !slice.is_empty() && self.folded_exact.contains(slice) {
                return true;
            }
        }
        false
    }

    fn inode_sets(&self) -> &(HashSet<InodePair>, HashSet<InodePair>) {
        self.inodes.get_or_init(|| {
            let exact = self
                .raw_paths
                .iter()
                .filter_map(|path| path_inode(self.repo_path, path))
                .collect();
            let ancestors = self
                .raw_ancestors
                .iter()
                .filter_map(|ancestor| path_inode(self.repo_path, ancestor))
                .collect();
            (exact, ancestors)
        })
    }

    fn matches_filesystem(&self, target_path: &[u8]) -> bool {
        // Pure-ASCII target paths cannot hit non-ASCII APFS equivalents (e.g. NFC/NFD).
        if target_path.is_ascii() {
            return false;
        }
        let (exact_inodes, ancestor_inodes) = self.inode_sets();
        if let Some(inode) = path_inode(self.repo_path, target_path)
            && (exact_inodes.contains(&inode) || ancestor_inodes.contains(&inode))
        {
            return true;
        }
        let mut slice = target_path;
        while let Some(slash_idx) = slice.iter().rposition(|&byte| byte == b'/') {
            slice = &slice[..slash_idx];
            if !slice.is_empty()
                && let Some(inode) = path_inode(self.repo_path, slice)
                && exact_inodes.contains(&inode)
            {
                return true;
            }
        }
        false
    }

    fn conflicts_with(&self, target_path: &[u8]) -> bool {
        self.matches_folded(target_path) || self.matches_filesystem(target_path)
    }
}

fn is_repo_ignore_case(runner: &ProcessRunner, repo_path: &Path) -> bool {
    runner
        .run_git_output(
            repo_path,
            GitRunMode::Read,
            ["config", "--bool", "--get", "core.ignorecase"],
        )
        .is_ok_and(|out| out.success && String::from_utf8_lossy(&out.stdout).trim() == "true")
}

fn diff_hits_any_path_ignore_case(
    runner: &ProcessRunner,
    repo_path: &Path,
    head_commit: &str,
    target_commit: &str,
    index: &IgnoreCaseChangedIndex<'_>,
) -> bool {
    let Ok(output) = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        [
            "diff",
            "--no-renames",
            "--name-only",
            "-z",
            head_commit,
            target_commit,
        ],
    ) else {
        return false;
    };
    if !output.success || output.stdout.is_empty() {
        return false;
    }

    output
        .stdout
        .split(|&b| b == b'\0')
        .map(trim_trailing_slashes)
        .filter(|target_path| !target_path.is_empty())
        .any(|target_path| index.conflicts_with(target_path))
}

fn target_tree_hits_dirty_path(
    runner: &ProcessRunner,
    repo_path: &Path,
    target_commit: &str,
    changed_paths: &[Vec<u8>],
    ancestors: &BTreeSet<Vec<u8>>,
    ignore_case: bool,
) -> bool {
    let Ok(output) = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["ls-tree", "-r", "--name-only", "-z", target_commit],
    ) else {
        return false;
    };
    if !output.success || output.stdout.is_empty() {
        return false;
    }

    if ignore_case {
        let index = IgnoreCaseChangedIndex::new(repo_path, changed_paths, ancestors);
        return output
            .stdout
            .split(|&b| b == b'\0')
            .map(trim_trailing_slashes)
            .filter(|target_path| !target_path.is_empty())
            .any(|target_path| index.conflicts_with(target_path));
    }

    let exact_set: BTreeSet<&[u8]> = changed_paths.iter().map(Vec::as_slice).collect();
    output
        .stdout
        .split(|&b| b == b'\0')
        .map(trim_trailing_slashes)
        .filter(|target_path| !target_path.is_empty())
        .any(|target_path| {
            if exact_set.contains(target_path) || ancestors.contains(target_path) {
                return true;
            }
            let mut slice = target_path;
            while let Some(slash_idx) = slice.iter().rposition(|&byte| byte == b'/') {
                slice = &slice[..slash_idx];
                if !slice.is_empty() && exact_set.contains(slice) {
                    return true;
                }
            }
            false
        })
}

fn read_current_head_raw_ref(runner: &ProcessRunner, repo_path: &Path) -> Option<Vec<u8>> {
    let output = runner
        .run_git_output(
            repo_path,
            GitRunMode::Read,
            ["symbolic-ref", "--quiet", "HEAD"],
        )
        .ok()?;
    if !output.success {
        return None;
    }
    let trimmed = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
    Some(trimmed.to_vec())
}

fn is_checked_out_in_other_worktree(
    runner: &ProcessRunner,
    repo_path: &Path,
    local_branch: &str,
) -> bool {
    let expected_ref = format!("refs/heads/{local_branch}");
    let Ok(worktrees) = read_worktrees(runner, repo_path) else {
        return false;
    };
    worktrees
        .iter()
        .any(|wt| !wt.is_current && wt.branch_ref.as_deref() == Some(expected_ref.as_str()))
}

pub(crate) fn local_branch_exists(
    runner: &ProcessRunner,
    repo_path: &Path,
    local_branch: &str,
) -> bool {
    let full_ref = format!("refs/heads/{local_branch}");
    runner
        .run_git_output(
            repo_path,
            GitRunMode::Read,
            ["show-ref", "--verify", "--quiet", &full_ref],
        )
        .is_ok_and(|out| out.success)
}

fn resolve_commit(runner: &ProcessRunner, repo_path: &Path, spec: &str) -> Option<String> {
    let output = runner
        .run_git_output(
            repo_path,
            GitRunMode::Read,
            ["rev-parse", "--verify", "--quiet", spec],
        )
        .ok()?;
    if !output.success {
        return None;
    }
    let oid = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    is_valid_commit_oid(&oid).then_some(oid)
}

struct SwitchFailureDiagnosis {
    failure_class: FailureClass,
    message_override: Option<String>,
}

fn ensure_creatable_local_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch: &str,
) -> Result<(), CommandError> {
    if let Some(lock_path) = runner.detect_index_lock(repo_path) {
        let lock_path = lock_path.to_string_lossy().into_owned();
        return Err(CommandError {
            message: format!("Another git process is running (lock file: {lock_path})."),
            output: String::new(),
            command: None,
            exit_code: None,
            failure_class: FailureClass::IndexLocked { lock_path },
        });
    }
    match validate_new_local_branch_name(runner, repo_path, branch)? {
        BranchNameValidation::Valid { .. } => Ok(()),
        BranchNameValidation::InvalidName { reason, .. }
        | BranchNameValidation::AlreadyExists { reason, .. } => Err(CommandError::internal(reason)),
    }
}

fn diagnose_dirty_switch_conflict(
    runner: &ProcessRunner,
    repo_path: &Path,
    target_commit: &str,
    status: &WorkingCopyStatus,
) -> SwitchFailureDiagnosis {
    let (changed_paths, ancestors) = collect_changed_paths_and_ancestors(status);
    if changed_paths.is_empty() {
        return SwitchFailureDiagnosis {
            failure_class: FailureClass::Other,
            message_override: None,
        };
    }

    let ignore_case = is_repo_ignore_case(runner, repo_path);
    let Some(head_commit) = resolve_commit(runner, repo_path, "HEAD^{commit}") else {
        // Without an initial commit `git stash` always fails, so keep Git's reason visible
        // and explain that blocking files must be moved, removed, or committed first.
        let message_override = target_tree_hits_dirty_path(
            runner,
            repo_path,
            target_commit,
            &changed_paths,
            &ancestors,
            ignore_case,
        )
        .then(|| {
            "Cannot stash uncommitted changes before the initial commit. Move, remove, or commit the blocking files and try again.".to_owned()
        });
        return SwitchFailureDiagnosis {
            failure_class: FailureClass::Other,
            message_override,
        };
    };

    let blocked = if ignore_case {
        let index = IgnoreCaseChangedIndex::new(repo_path, &changed_paths, &ancestors);
        diff_hits_any_path_ignore_case(runner, repo_path, &head_commit, target_commit, &index)
    } else if diff_hits_any_path(
        runner,
        repo_path,
        &head_commit,
        target_commit,
        &changed_paths,
        None,
    ) {
        true
    } else if !ancestors.is_empty() {
        let ancestor_list: Vec<Vec<u8>> = ancestors.iter().cloned().collect();
        diff_hits_any_path(
            runner,
            repo_path,
            &head_commit,
            target_commit,
            &ancestor_list,
            Some(&ancestors),
        )
    } else {
        false
    };

    SwitchFailureDiagnosis {
        failure_class: if blocked {
            FailureClass::CheckoutBlockedByLocalChanges
        } else {
            FailureClass::Other
        },
        message_override: None,
    }
}

/// Classifies a non-zero `git switch` failure using repository state and git
/// plumbing rather than localized error messages (Spec D8).
fn classify_switch_failure(
    runner: &ProcessRunner,
    repo_path: &Path,
    target: &CheckoutTarget,
) -> SwitchFailureDiagnosis {
    if let Some(lock_path) = runner.detect_index_lock(repo_path) {
        return SwitchFailureDiagnosis {
            failure_class: FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            },
            message_override: None,
        };
    }

    let blocked_by_ref_or_worktree = match target {
        CheckoutTarget::Remote { branch, .. } => local_branch_exists(runner, repo_path, branch),
        CheckoutTarget::Local { branch } => {
            is_checked_out_in_other_worktree(runner, repo_path, branch)
        }
    };
    if blocked_by_ref_or_worktree {
        return SwitchFailureDiagnosis {
            failure_class: FailureClass::Other,
            message_override: None,
        };
    }

    let Ok(status) = read_working_copy_status(runner, repo_path) else {
        return SwitchFailureDiagnosis {
            failure_class: FailureClass::Other,
            message_override: None,
        };
    };
    if status.operation != RepositoryOperation::None
        || status.entries.is_empty()
        || status.entries.iter().any(|entry| entry.conflicted)
    {
        return SwitchFailureDiagnosis {
            failure_class: FailureClass::Other,
            message_override: None,
        };
    }

    let Some(target_commit) = resolve_commit(runner, repo_path, &target.target_commit_spec())
    else {
        return SwitchFailureDiagnosis {
            failure_class: FailureClass::Other,
            message_override: None,
        };
    };

    diagnose_dirty_switch_conflict(runner, repo_path, &target_commit, &status)
}

/// Switches the working copy to a local branch or creates and switches to a
/// local tracking branch from a remote branch (AC-031, AC-032, D5, D8).
pub(crate) fn checkout_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    target: &CheckoutTarget,
) -> Result<CheckoutBranchResult, CommandError> {
    target.validate()?;
    if let CheckoutTarget::Remote { branch, .. } = target {
        ensure_creatable_local_branch(runner, repo_path, branch)?;
    }

    let previous_head = read_current_head_raw_ref(runner, repo_path);
    let expected_head_ref = format!("refs/heads/{}", target.local_branch_name()).into_bytes();

    let output = match target {
        CheckoutTarget::Local { branch } => runner.run_git_output(
            repo_path,
            GitRunMode::Mutation,
            ["switch", "--no-guess", "--no-overwrite-ignore", branch],
        )?,
        CheckoutTarget::Remote { remote, branch } => {
            let remote_ref = format!("refs/remotes/{remote}/{branch}");
            runner.run_git_output(
                repo_path,
                GitRunMode::Mutation,
                [
                    "switch",
                    "--no-overwrite-ignore",
                    "--track=direct",
                    "-c",
                    branch,
                    &remote_ref,
                ],
            )?
        }
    };

    if output.success {
        return Ok(CheckoutBranchResult {
            branch: target.local_branch_name().to_owned(),
            created_tracking: target.created_tracking(),
            hook_error: None,
        });
    }

    // A non-zero post-checkout hook fails *after* HEAD and the working tree have moved.
    let current_head = read_current_head_raw_ref(runner, repo_path);
    if previous_head.as_deref() != Some(expected_head_ref.as_slice())
        && current_head.as_deref() == Some(expected_head_ref.as_slice())
    {
        return Ok(CheckoutBranchResult {
            branch: target.local_branch_name().to_owned(),
            created_tracking: target.created_tracking(),
            hook_error: Some(CommandError::from_git_failure(
                output.command,
                output.exit_code,
                &output.stdout,
                &output.stderr,
                FailureClass::Other,
            )),
        });
    }

    let diagnosis = classify_switch_failure(runner, repo_path, target);
    let mut error = CommandError::from_git_failure(
        output.command,
        output.exit_code,
        &output.stdout,
        &output.stderr,
        diagnosis.failure_class,
    );
    if let Some(message) = diagnosis.message_override {
        error.message = message;
    }
    Err(error)
}

/// Stashes every uncommitted change (untracked files included) and then
/// switches to `target` (AC-033, AC-096).
pub(crate) fn stash_and_switch(
    runner: &ProcessRunner,
    repo_path: &Path,
    target: &CheckoutTarget,
) -> Result<StashAndSwitchResult, CommandError> {
    target.validate()?;
    if let CheckoutTarget::Remote { branch, .. } = target {
        ensure_creatable_local_branch(runner, repo_path, branch)?;
    }

    let stash_message = format!("Before switching to {}", target.display_label());
    let created_stash = match stashes::create_stash(runner, repo_path, Some(&stash_message))? {
        CreateStashResult::Created { stash } => Some(stash),
        CreateStashResult::NothingToStash => None,
    };

    match checkout_branch(runner, repo_path, target) {
        Ok(switched) => Ok(StashAndSwitchResult::Switched {
            branch: switched.branch,
            created_tracking: switched.created_tracking,
            stash: created_stash,
            hook_error: switched.hook_error,
        }),
        Err(error) => {
            if let Some(stash) = created_stash {
                Ok(StashAndSwitchResult::SwitchFailedAfterStash {
                    branch: target.local_branch_name().to_owned(),
                    stash,
                    error,
                })
            } else {
                Err(error)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::refs::{HeadState, read_refs};
    use crate::git::stashes::read_stashes;
    use crate::shell_env::{ExecutableKind, ShellEnv};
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

    fn commit_file(runner: &ProcessRunner, dir: &Path, rel: &str, content: &str, message: &str) {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&path, content).expect("write file");
        git_run(runner, dir, ["add", rel]);
        git_run(runner, dir, ["commit", "-m", message]);
    }

    fn current_branch(runner: &ProcessRunner, dir: &Path) -> String {
        let head = read_refs(runner, dir).expect("read refs").0.head;
        match head {
            HeadState::Branch { name, .. } => name,
            HeadState::Detached { commit } => {
                assert!(
                    commit.is_empty(),
                    "expected branch HEAD, got Detached({commit})"
                );
                String::new()
            }
            HeadState::Unborn { name, .. } => {
                assert!(name.is_empty(), "expected branch HEAD, got Unborn({name})");
                String::new()
            }
        }
    }

    #[test]
    fn integration_switch_carries_non_conflicting_changes() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        commit_file(&runner, &repo, "shared.txt", "base\n", "base");
        commit_file(&runner, &repo, "notes.txt", "original\n", "notes");

        git_run(&runner, &repo, ["switch", "-c", "feature"]);
        commit_file(&runner, &repo, "feature-only.txt", "feat\n", "feat commit");
        git_run(&runner, &repo, ["switch", "main"]);

        // Non-conflicting tracked modification + unrelated untracked file carry over.
        fs::write(repo.join("notes.txt"), "edited locally\n").expect("edit notes");
        fs::write(repo.join("scratch.txt"), "untracked\n").expect("write untracked");

        let outcome = checkout_branch(
            &runner,
            &repo,
            &CheckoutTarget::Local {
                branch: "feature".to_owned(),
            },
        )
        .expect("switch succeeds with non-conflicting changes");

        assert_eq!(
            outcome,
            CheckoutBranchResult {
                branch: "feature".to_owned(),
                created_tracking: None,
                hook_error: None,
            }
        );
        assert_eq!(current_branch(&runner, &repo), "feature");
        assert_eq!(
            fs::read_to_string(repo.join("notes.txt")).expect("read notes"),
            "edited locally\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("scratch.txt")).expect("read untracked"),
            "untracked\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("feature-only.txt")).expect("read feature file"),
            "feat\n"
        );
    }

    #[test]
    fn integration_classifies_blocked_checkout_from_tracked_and_untracked_and_dir_collision() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        commit_file(&runner, &repo, "conflict.txt", "base\n", "base");

        git_run(&runner, &repo, ["switch", "-c", "target"]);
        commit_file(
            &runner,
            &repo,
            "conflict.txt",
            "target version\n",
            "modify conflict",
        );
        commit_file(&runner, &repo, "incoming.txt", "from target\n", "incoming");
        commit_file(
            &runner,
            &repo,
            "nested",
            "file named nested\n",
            "nested file",
        );
        git_run(&runner, &repo, ["switch", "main"]);

        // 1. Tracked modification on conflict.txt blocks switch.
        fs::write(repo.join("conflict.txt"), "dirty local\n").expect("dirty tracked");
        let tracked_err = checkout_branch(
            &runner,
            &repo,
            &CheckoutTarget::Local {
                branch: "target".to_owned(),
            },
        )
        .expect_err("tracked change blocks switch");
        assert_eq!(
            tracked_err.failure_class,
            FailureClass::CheckoutBlockedByLocalChanges
        );
        assert_ne!(tracked_err.output, "");
        assert_eq!(current_branch(&runner, &repo), "main");

        // Also when staged.
        git_run(&runner, &repo, ["add", "conflict.txt"]);
        let staged_err = checkout_branch(
            &runner,
            &repo,
            &CheckoutTarget::Local {
                branch: "target".to_owned(),
            },
        )
        .expect_err("staged change blocks switch");
        assert_eq!(
            staged_err.failure_class,
            FailureClass::CheckoutBlockedByLocalChanges
        );
        git_run(&runner, &repo, ["reset", "HEAD", "--", "conflict.txt"]);
        git_run(&runner, &repo, ["checkout", "--", "conflict.txt"]);

        // 2. Untracked file colliding with incoming.txt blocks switch.
        fs::write(repo.join("incoming.txt"), "untracked local\n").expect("untracked conflict");
        let untracked_err = checkout_branch(
            &runner,
            &repo,
            &CheckoutTarget::Local {
                branch: "target".to_owned(),
            },
        )
        .expect_err("untracked file blocks switch");
        assert_eq!(
            untracked_err.failure_class,
            FailureClass::CheckoutBlockedByLocalChanges
        );
        assert_eq!(current_branch(&runner, &repo), "main");
        fs::remove_file(repo.join("incoming.txt")).expect("remove incoming.txt");

        // 3. Untracked file inside directory colliding with file `nested` on target.
        fs::create_dir_all(repo.join("nested")).expect("mkdir nested");
        fs::write(repo.join("nested/child.txt"), "child\n").expect("write child");
        let dir_err = checkout_branch(
            &runner,
            &repo,
            &CheckoutTarget::Local {
                branch: "target".to_owned(),
            },
        )
        .expect_err("dir/file collision blocks switch");
        assert_eq!(
            dir_err.failure_class,
            FailureClass::CheckoutBlockedByLocalChanges
        );
        assert_eq!(current_branch(&runner, &repo), "main");
    }

    fn setup_remote_and_clone(
        runner: &ProcessRunner,
        temp: &TempDir,
        remote_branch: &str,
    ) -> std::path::PathBuf {
        let remote_bare = temp.path().join("origin.git");
        let seed_repo = temp.path().join("seed");
        let work_repo = temp.path().join("work");

        git_run(
            runner,
            temp.path(),
            ["init", "--bare", &remote_bare.to_string_lossy()],
        );
        init_repo(runner, &seed_repo);
        commit_file(runner, &seed_repo, "app.txt", "v1\n", "init");
        git_run(
            runner,
            &seed_repo,
            ["remote", "add", "origin", &remote_bare.to_string_lossy()],
        );
        git_run(runner, &seed_repo, ["push", "-u", "origin", "main"]);
        git_run(
            runner,
            &remote_bare,
            ["symbolic-ref", "HEAD", "refs/heads/main"],
        );

        git_run(runner, &seed_repo, ["switch", "-c", remote_branch]);
        commit_file(runner, &seed_repo, "app.txt", "v2\n", "remote topic");
        git_run(runner, &seed_repo, ["push", "origin", remote_branch]);

        git_run(
            runner,
            temp.path(),
            [
                "clone",
                &remote_bare.to_string_lossy(),
                &work_repo.to_string_lossy(),
            ],
        );
        git_run(
            runner,
            &work_repo,
            ["config", "core.hooksPath", "/dev/null"],
        );
        git_run(runner, &work_repo, ["config", "commit.gpgsign", "false"]);
        git_run(runner, &work_repo, ["config", "user.name", "Canopy Test"]);
        git_run(
            runner,
            &work_repo,
            ["config", "user.email", "test@example.com"],
        );
        work_repo
    }

    #[test]
    fn integration_checks_out_remote_only_branch_with_tracking_and_stash_and_switch() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let work_repo = setup_remote_and_clone(&runner, &temp, "feat/remote-topic");

        // Clean checkout of remote-only branch creates local tracking branch.
        let outcome = checkout_branch(
            &runner,
            &work_repo,
            &CheckoutTarget::Remote {
                remote: "origin".to_owned(),
                branch: "feat/remote-topic".to_owned(),
            },
        )
        .expect("remote-only checkout succeeds");
        assert_eq!(
            outcome,
            CheckoutBranchResult {
                branch: "feat/remote-topic".to_owned(),
                created_tracking: Some("origin/feat/remote-topic".to_owned()),
                hook_error: None,
            }
        );
        assert_eq!(current_branch(&runner, &work_repo), "feat/remote-topic");
        assert_eq!(
            git_run(
                &runner,
                &work_repo,
                ["config", "--get", "branch.feat/remote-topic.remote"]
            ),
            "origin"
        );
        assert_eq!(
            git_run(
                &runner,
                &work_repo,
                ["config", "--get", "branch.feat/remote-topic.merge"]
            ),
            "refs/heads/feat/remote-topic"
        );

        // Switching to a remote branch when local already exists fails as Other (not blocked by changes).
        git_run(&runner, &work_repo, ["switch", "main"]);
        let exists_err = checkout_branch(
            &runner,
            &work_repo,
            &CheckoutTarget::Remote {
                remote: "origin".to_owned(),
                branch: "feat/remote-topic".to_owned(),
            },
        )
        .expect_err("existing local branch prevents -c");
        assert_eq!(exists_err.failure_class, FailureClass::Other);

        // Delete local branch and test blocked remote-only checkout + stash_and_switch.
        git_run(&runner, &work_repo, ["branch", "-D", "feat/remote-topic"]);
        fs::write(work_repo.join("app.txt"), "dirty local\n").expect("dirty app.txt");
        fs::write(work_repo.join("untracked.txt"), "untracked note\n").expect("untracked");

        let blocked = checkout_branch(
            &runner,
            &work_repo,
            &CheckoutTarget::Remote {
                remote: "origin".to_owned(),
                branch: "feat/remote-topic".to_owned(),
            },
        )
        .expect_err("remote checkout blocked by local change");
        assert_eq!(
            blocked.failure_class,
            FailureClass::CheckoutBlockedByLocalChanges
        );
        assert_eq!(current_branch(&runner, &work_repo), "main");

        let stash_switch = stash_and_switch(
            &runner,
            &work_repo,
            &CheckoutTarget::Remote {
                remote: "origin".to_owned(),
                branch: "feat/remote-topic".to_owned(),
            },
        )
        .expect("stash and switch succeeds");
        assert!(matches!(
            stash_switch,
            StashAndSwitchResult::Switched {
                ref branch,
                created_tracking: Some(ref tracking),
                stash: Some(_),
                hook_error: None,
            } if branch == "feat/remote-topic" && tracking == "origin/feat/remote-topic"
        ));
        assert_eq!(current_branch(&runner, &work_repo), "feat/remote-topic");
        assert!(!work_repo.join("untracked.txt").exists());
        assert_eq!(
            fs::read_to_string(work_repo.join("app.txt")).expect("read app"),
            "v2\n"
        );
        let stashes = read_stashes(&runner, &work_repo, true).expect("read stashes");
        assert_eq!(stashes.len(), 1);
    }

    #[test]
    fn integration_stash_and_switch_leaves_stash_when_switch_still_fails_and_detects_index_lock() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        commit_file(&runner, &repo, "file.txt", "base\n", "base");

        git_run(&runner, &repo, ["switch", "-c", "wt-branch"]);
        commit_file(&runner, &repo, "file.txt", "wt version\n", "wt commit");
        git_run(&runner, &repo, ["switch", "main"]);

        // Check out `wt-branch` in another worktree.
        let wt_dir = temp.path().join("wt-other");
        git_run(
            &runner,
            &repo,
            ["worktree", "add", &wt_dir.to_string_lossy(), "wt-branch"],
        );

        // Even with a conflicting dirty file, switching to a worktree-locked branch is FailureClass::Other.
        fs::write(repo.join("file.txt"), "dirty local\n").expect("dirty file");
        fs::write(repo.join("extra.txt"), "untracked extra\n").expect("untracked");
        let wt_err = checkout_branch(
            &runner,
            &repo,
            &CheckoutTarget::Local {
                branch: "wt-branch".to_owned(),
            },
        )
        .expect_err("branch checked out in another worktree fails");
        assert_eq!(wt_err.failure_class, FailureClass::Other);

        // Verify stash_and_switch when switch still fails after creating the stash (AC-096).
        let main_head = git_run(&runner, &repo, ["rev-parse", "HEAD"]);
        let outcome = stash_and_switch(
            &runner,
            &repo,
            &CheckoutTarget::Local {
                branch: "wt-branch".to_owned(),
            },
        )
        .expect("stash_and_switch returns SwitchFailedAfterStash");
        assert!(matches!(
            &outcome,
            StashAndSwitchResult::SwitchFailedAfterStash {
                branch,
                stash,
                error,
            } if branch == "wt-branch"
                && stash.base_commit == main_head
                && !error.output.is_empty()
                && error.failure_class == FailureClass::Other
        ));
        assert_eq!(current_branch(&runner, &repo), "main");
        assert!(!repo.join("extra.txt").exists());
        let stashes = read_stashes(&runner, &repo, true).expect("read stashes");
        assert_eq!(stashes.len(), 1);

        // Index lock check preserves lock file and classifies IndexLocked (AC-070).
        let lock_path = repo.join(".git/index.lock");
        fs::write(&lock_path, "locked").expect("write index.lock");
        let lock_err = checkout_branch(
            &runner,
            &repo,
            &CheckoutTarget::Local {
                branch: "wt-branch".to_owned(),
            },
        )
        .expect_err("index lock fails");
        assert!(matches!(
            lock_err.failure_class,
            FailureClass::IndexLocked { .. }
        ));
        assert!(lock_path.exists());
        fs::remove_file(&lock_path).expect("remove index.lock");
    }

    #[test]
    fn integration_protects_ignored_files_and_classifies_case_insensitive_collisions() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        commit_file(&runner, &repo, ".gitignore", ".env\n", "gitignore");

        git_run(&runner, &repo, ["switch", "-c", "target"]);
        fs::write(repo.join(".env"), "TRACKED=1\n").expect("write tracked env");
        git_run(&runner, &repo, ["add", "-f", ".env"]);
        git_run(&runner, &repo, ["commit", "-m", "track env"]);
        commit_file(&runner, &repo, "readme", "target readme\n", "add readme");
        git_run(&runner, &repo, ["switch", "main"]);

        // 1. `--no-overwrite-ignore` preserves ignored `.env` instead of silently replacing it.
        fs::write(repo.join(".env"), "SECRET=keep\n").expect("write ignored env");
        let ignore_err = checkout_branch(
            &runner,
            &repo,
            &CheckoutTarget::Local {
                branch: "target".to_owned(),
            },
        )
        .expect_err("ignored file collision must refuse switch");
        assert_eq!(ignore_err.failure_class, FailureClass::Other);
        assert_eq!(current_branch(&runner, &repo), "main");
        assert_eq!(
            fs::read_to_string(repo.join(".env")).expect("read .env"),
            "SECRET=keep\n"
        );
        fs::remove_file(repo.join(".env")).expect("remove .env");

        // 2. Test case-folded collision index deterministically regardless of host filesystem,
        // and verify end-to-end checkout classification when the volume is case-insensitive.
        let raw_paths = vec![
            b"README".to_vec(),
            "sub_\u{03C2}/item.txt".as_bytes().to_vec(),
        ];
        let ancestors = BTreeSet::from(["sub_\u{03C2}".as_bytes().to_vec()]);
        let index = IgnoreCaseChangedIndex::new(&repo, &raw_paths, &ancestors);
        assert!(index.conflicts_with(b"readme"));
        assert!(index.conflicts_with("SUB_\u{03A3}".as_bytes()));
        assert!(!index.conflicts_with("SUB_\u{03A3}/other.txt".as_bytes()));

        fs::write(repo.join(".case-probe"), "1").expect("write case probe");
        let volume_is_case_insensitive = repo.join(".CASE-PROBE").exists();
        fs::remove_file(repo.join(".case-probe")).expect("remove case probe");

        if volume_is_case_insensitive {
            git_run(&runner, &repo, ["config", "core.ignorecase", "true"]);
            fs::write(repo.join("README"), "local readme\n").expect("write README");
            let case_err = checkout_branch(
                &runner,
                &repo,
                &CheckoutTarget::Local {
                    branch: "target".to_owned(),
                },
            )
            .expect_err("case-folded collision blocks switch");
            assert_eq!(
                case_err.failure_class,
                FailureClass::CheckoutBlockedByLocalChanges
            );
            assert_eq!(current_branch(&runner, &repo), "main");
            fs::remove_file(repo.join("README")).expect("remove README");

            // Greek sigma `Σ` vs `ς` also collides on APFS.
            git_run(&runner, &repo, ["switch", "target"]);
            commit_file(&runner, &repo, "\u{03A3}", "sigma\n", "add sigma");
            git_run(&runner, &repo, ["switch", "main"]);
            fs::write(repo.join("\u{03C2}"), "final sigma\n").expect("write final sigma");
            let sigma_err = checkout_branch(
                &runner,
                &repo,
                &CheckoutTarget::Local {
                    branch: "target".to_owned(),
                },
            )
            .expect_err("unicode case-folded collision blocks switch");
            assert_eq!(
                sigma_err.failure_class,
                FailureClass::CheckoutBlockedByLocalChanges
            );
        }
    }

    #[test]
    fn integration_validates_remote_tracking_namespace_and_rename_sources_and_unborn_head() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");

        // 1. Existing local branch `release` rejects `origin/release/v2` before git switch
        // can mutate index/worktree and before creating any stash.
        let work_repo = setup_remote_and_clone(&runner, &temp, "release/v2");
        git_run(&runner, &work_repo, ["branch", "release"]);
        fs::write(work_repo.join("notes.txt"), "dirty\n").expect("write dirty");

        let ns_err = checkout_branch(
            &runner,
            &work_repo,
            &CheckoutTarget::Remote {
                remote: "origin".to_owned(),
                branch: "release/v2".to_owned(),
            },
        )
        .expect_err("D/F branch conflict must fail cleanly");
        assert_eq!(ns_err.failure_class, FailureClass::Other);
        assert_eq!(current_branch(&runner, &work_repo), "main");
        assert_eq!(
            git_run(&runner, &work_repo, ["diff", "--cached", "--name-only"]),
            ""
        );

        let stash_ns_err = stash_and_switch(
            &runner,
            &work_repo,
            &CheckoutTarget::Remote {
                remote: "origin".to_owned(),
                branch: "release/v2".to_owned(),
            },
        )
        .expect_err("stash_and_switch must validate namespace before stashing");
        assert_eq!(stash_ns_err.failure_class, FailureClass::Other);
        assert_eq!(
            read_stashes(&runner, &work_repo, true).expect("read stashes"),
            vec![]
        );
        fs::remove_file(work_repo.join("notes.txt")).expect("remove notes.txt");

        // 2. Rename `old.txt` -> `new.txt` with dirty `old.txt` under core.ignorecase=true
        // still classifies as CheckoutBlockedByLocalChanges (--no-renames includes old.txt).
        let rename_repo = temp.path().join("rename-repo");
        init_repo(&runner, &rename_repo);
        git_run(&runner, &rename_repo, ["config", "core.ignorecase", "true"]);
        commit_file(&runner, &rename_repo, "old.txt", "same body\n", "add old");
        git_run(&runner, &rename_repo, ["switch", "-c", "renamed"]);
        git_run(&runner, &rename_repo, ["mv", "old.txt", "new.txt"]);
        git_run(&runner, &rename_repo, ["commit", "-m", "rename to new"]);
        git_run(&runner, &rename_repo, ["switch", "main"]);
        fs::write(rename_repo.join("old.txt"), "local edit\n").expect("edit old.txt");

        let rename_err = checkout_branch(
            &runner,
            &rename_repo,
            &CheckoutTarget::Local {
                branch: "renamed".to_owned(),
            },
        )
        .expect_err("dirty rename source blocks switch");
        assert_eq!(
            rename_err.failure_class,
            FailureClass::CheckoutBlockedByLocalChanges
        );

        // 3. Unborn HEAD blocked by an untracked file does not offer Stash and switch.
        let unborn_repo = temp.path().join("unborn-repo");
        init_repo(&runner, &unborn_repo);
        let target_src = temp.path().join("target-src");
        init_repo(&runner, &target_src);
        commit_file(
            &runner,
            &target_src,
            "untracked.txt",
            "from target\n",
            "init",
        );
        git_run(
            &runner,
            &unborn_repo,
            [
                "fetch",
                &target_src.to_string_lossy(),
                "refs/heads/main:refs/heads/incoming",
            ],
        );
        fs::write(unborn_repo.join("untracked.txt"), "local\n").expect("write untracked");

        let unborn_err = checkout_branch(
            &runner,
            &unborn_repo,
            &CheckoutTarget::Local {
                branch: "incoming".to_owned(),
            },
        )
        .expect_err("unborn blocked checkout refuses");
        assert_eq!(unborn_err.failure_class, FailureClass::Other);
        assert!(unborn_err.message.contains("initial commit"));
        assert_ne!(unborn_err.output, "");
    }

    #[test]
    fn integration_distinguishes_post_checkout_hook_failure_from_failed_switch() {
        use std::os::unix::fs::PermissionsExt;

        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        commit_file(&runner, &repo, "file.txt", "base\n", "base");

        git_run(&runner, &repo, ["switch", "-c", "target"]);
        commit_file(&runner, &repo, "file.txt", "target\n", "target change");
        git_run(&runner, &repo, ["switch", "main"]);

        // Install a failing post-checkout hook (git exits 1 *after* switching HEAD).
        let hooks_dir = repo.join(".git/hooks");
        fs::create_dir_all(&hooks_dir).expect("create hooks dir");
        git_run(
            &runner,
            &repo,
            ["config", "core.hooksPath", &hooks_dir.to_string_lossy()],
        );
        let hook_path = hooks_dir.join("post-checkout");
        fs::write(&hook_path, "#!/bin/sh\necho 'hook boom' >&2\nexit 1\n").expect("write hook");
        let mut perms = fs::metadata(&hook_path).expect("stat hook").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&hook_path, perms).expect("chmod hook");

        fs::write(repo.join("file.txt"), "dirty local\n").expect("dirty local");
        let outcome = stash_and_switch(
            &runner,
            &repo,
            &CheckoutTarget::Local {
                branch: "target".to_owned(),
            },
        )
        .expect("switch completed despite hook failure");

        assert!(matches!(
            &outcome,
            StashAndSwitchResult::Switched {
                branch,
                created_tracking: None,
                stash: Some(_),
                hook_error: Some(err),
            } if branch == "target" && err.output.contains("hook boom")
        ));
        assert_eq!(current_branch(&runner, &repo), "target");
    }
}
