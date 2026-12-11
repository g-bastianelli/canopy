use std::collections::BTreeSet;
use std::ffi::{OsStr, OsString};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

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
    head_commit: Option<&str>,
    target_commit: &str,
    pathspecs: &[Vec<u8>],
    exact_filter: Option<&BTreeSet<Vec<u8>>>,
) -> bool {
    for chunk in pathspecs.chunks(PATHSPEC_CHUNK_SIZE) {
        let mut args: Vec<OsString> = Vec::with_capacity(8 + chunk.len());
        args.push("--literal-pathspecs".into());
        if let Some(head) = head_commit {
            args.push("diff".into());
            args.push("--name-only".into());
            args.push("-z".into());
            args.push(head.into());
            args.push(target_commit.into());
        } else {
            args.push("ls-tree".into());
            args.push("-r".into());
            args.push("--name-only".into());
            args.push("-z".into());
            args.push(target_commit.into());
        }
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
    head_commit: Option<&str>,
    target_commit: &str,
    changed_paths: &[Vec<u8>],
) -> bool {
    let args: Vec<OsString> = if let Some(head) = head_commit {
        vec![
            "diff".into(),
            "--name-only".into(),
            "-z".into(),
            head.into(),
            target_commit.into(),
        ]
    } else {
        vec![
            "ls-tree".into(),
            "-r".into(),
            "--name-only".into(),
            "-z".into(),
            target_commit.into(),
        ]
    };

    let Ok(output) = runner.run_git_output(repo_path, GitRunMode::Read, &args) else {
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
        .any(|target_path| {
            changed_paths.iter().any(|changed| {
                path_bytes_eq(target_path, changed, true)
                    || has_path_prefix(target_path, changed, true)
                    || has_path_prefix(changed, target_path, true)
            })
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

fn local_branch_exists(runner: &ProcessRunner, repo_path: &Path, local_branch: &str) -> bool {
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

/// Classifies a non-zero `git switch` failure using repository state and git
/// plumbing rather than localized error messages (Spec D8).
fn classify_switch_failure(
    runner: &ProcessRunner,
    repo_path: &Path,
    target: &CheckoutTarget,
) -> FailureClass {
    if let Some(lock_path) = runner.detect_index_lock(repo_path) {
        return FailureClass::IndexLocked {
            lock_path: lock_path.to_string_lossy().into_owned(),
        };
    }

    match target {
        CheckoutTarget::Remote { branch, .. } => {
            if local_branch_exists(runner, repo_path, branch) {
                return FailureClass::Other;
            }
        }
        CheckoutTarget::Local { branch } => {
            if is_checked_out_in_other_worktree(runner, repo_path, branch) {
                return FailureClass::Other;
            }
        }
    }

    let Ok(status) = read_working_copy_status(runner, repo_path) else {
        return FailureClass::Other;
    };
    if status.operation != RepositoryOperation::None
        || status.entries.is_empty()
        || status.entries.iter().any(|entry| entry.conflicted)
    {
        return FailureClass::Other;
    }

    let Some(target_commit) = resolve_commit(runner, repo_path, &target.target_commit_spec())
    else {
        return FailureClass::Other;
    };

    let head_commit = resolve_commit(runner, repo_path, "HEAD^{commit}");
    let (changed_paths, ancestors) = collect_changed_paths_and_ancestors(&status);
    if changed_paths.is_empty() {
        return FailureClass::Other;
    }

    if is_repo_ignore_case(runner, repo_path) {
        if diff_hits_any_path_ignore_case(
            runner,
            repo_path,
            head_commit.as_deref(),
            &target_commit,
            &changed_paths,
        ) {
            return FailureClass::CheckoutBlockedByLocalChanges;
        }
        return FailureClass::Other;
    }

    if diff_hits_any_path(
        runner,
        repo_path,
        head_commit.as_deref(),
        &target_commit,
        &changed_paths,
        None,
    ) {
        return FailureClass::CheckoutBlockedByLocalChanges;
    }

    if !ancestors.is_empty() {
        let ancestor_list: Vec<Vec<u8>> = ancestors.iter().cloned().collect();
        if diff_hits_any_path(
            runner,
            repo_path,
            head_commit.as_deref(),
            &target_commit,
            &ancestor_list,
            Some(&ancestors),
        ) {
            return FailureClass::CheckoutBlockedByLocalChanges;
        }
    }

    FailureClass::Other
}

/// Switches the working copy to a local branch or creates and switches to a
/// local tracking branch from a remote branch (AC-031, AC-032, D5, D8).
pub(crate) fn checkout_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    target: &CheckoutTarget,
) -> Result<CheckoutBranchResult, CommandError> {
    target.validate()?;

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

    let failure_class = classify_switch_failure(runner, repo_path, target);
    Err(CommandError::from_git_failure(
        output.command,
        output.exit_code,
        &output.stdout,
        &output.stderr,
        failure_class,
    ))
}

/// Stashes every uncommitted change (untracked files included) and then
/// switches to `target` (AC-033, AC-096).
pub(crate) fn stash_and_switch(
    runner: &ProcessRunner,
    repo_path: &Path,
    target: &CheckoutTarget,
) -> Result<StashAndSwitchResult, CommandError> {
    target.validate()?;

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

        // 2. When `core.ignorecase` is true, `README` vs `readme` is classified as blocked.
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
