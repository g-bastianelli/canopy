use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::ErrorKind;
use std::os::unix::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::checkout::local_branch_exists;
use crate::git::error::{CommandError, FailureClass, combine_output};
use crate::git::history::is_valid_commit_oid;
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::git::worktrees::read_worktrees;
use crate::paradev::{self, ParadevWorkspace};

/// Validation outcome for a proposed new local branch name (AC-035).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BranchNameValidation {
    #[serde(rename_all = "camelCase")]
    Valid { branch: String },
    #[serde(rename_all = "camelCase")]
    InvalidName { branch: String, reason: String },
    #[serde(rename_all = "camelCase")]
    AlreadyExists { branch: String, reason: String },
}

/// Outcome of attempting to create and switch to a local branch (AC-034, AC-035).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CreateBranchResult {
    #[serde(rename_all = "camelCase")]
    Created { branch: String, commit: String },
    #[serde(rename_all = "camelCase")]
    InvalidName { branch: String, reason: String },
    #[serde(rename_all = "camelCase")]
    AlreadyExists { branch: String, reason: String },
}

/// Inspection result before confirming deletion of a local branch (AC-036, AC-037).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LocalBranchDeletePlan {
    #[serde(rename_all = "camelCase")]
    Confirm {
        branch: String,
        tip_hash: String,
        unreachable_commit_count: u32,
    },
    #[serde(rename_all = "camelCase")]
    RefusedCurrentBranch { branch: String },
    #[serde(rename_all = "camelCase")]
    RefusedCheckedOutInWorktree {
        branch: String,
        worktree_name: String,
        worktree_path: Option<String>,
        worktree_is_missing: bool,
        paradev_workspace: Option<ParadevWorkspace>,
        worktree_delete: Option<WorktreeDeleteOffer>,
    },
}

/// Outcome of deleting a local branch after confirmation (AC-036, AC-037).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DeleteLocalBranchResult {
    #[serde(rename_all = "camelCase")]
    Deleted {
        branch: String,
        config_cleanup_error: Option<CommandError>,
    },
    #[serde(rename_all = "camelCase")]
    ConfirmationChanged {
        branch: String,
        tip_hash: String,
        unreachable_commit_count: u32,
    },
    #[serde(rename_all = "camelCase")]
    RefusedCurrentBranch { branch: String },
    #[serde(rename_all = "camelCase")]
    RefusedCheckedOutInWorktree {
        branch: String,
        worktree_name: String,
        worktree_path: Option<String>,
        worktree_is_missing: bool,
        paradev_workspace: Option<ParadevWorkspace>,
        worktree_delete: Option<WorktreeDeleteOffer>,
    },
}

/// What deleting the worktree that holds a refused branch removes, as shown in
/// the confirmation. Absent for the main working tree, a locked or missing
/// worktree, or one whose Paradev lookup failed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDeleteOffer {
    pub worktree_path: String,
    pub paradev_workspace_id: Option<String>,
    pub tip_hash: String,
    pub unreachable_commit_count: u32,
}

/// Outcome of deleting the worktree (or Paradev workspace) holding a branch,
/// then the branch itself. Failing to remove the worktree is an error instead.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DeleteWorktreeAndBranchResult {
    #[serde(rename_all = "camelCase")]
    Deleted {
        branch: String,
        config_cleanup_error: Option<CommandError>,
    },
    /// The worktree is already gone, but the branch could not be deleted.
    #[serde(rename_all = "camelCase")]
    BranchKept { branch: String, error: CommandError },
}

/// A worktree Canopy may remove, and the Paradev workspace that owns it, if any.
struct WorktreeRemoval {
    path: String,
    paradev_workspace_id: Option<String>,
}

enum DeleteRefusal {
    CurrentBranch {
        branch: String,
    },
    CheckedOutInWorktree {
        branch: String,
        worktree_name: String,
        worktree_path: Option<String>,
        worktree_is_missing: bool,
        paradev_workspace: Option<ParadevWorkspace>,
        removal: Option<WorktreeRemoval>,
    },
}

impl DeleteRefusal {
    fn into_plan(self, worktree_delete: Option<WorktreeDeleteOffer>) -> LocalBranchDeletePlan {
        match self {
            Self::CurrentBranch { branch } => {
                LocalBranchDeletePlan::RefusedCurrentBranch { branch }
            }
            Self::CheckedOutInWorktree {
                branch,
                worktree_name,
                worktree_path,
                worktree_is_missing,
                paradev_workspace,
                removal: _,
            } => LocalBranchDeletePlan::RefusedCheckedOutInWorktree {
                branch,
                worktree_name,
                worktree_path,
                worktree_is_missing,
                paradev_workspace,
                worktree_delete,
            },
        }
    }
}

fn bytes_have_path_prefix(candidate: &[u8], prefix: &[u8]) -> bool {
    candidate
        .strip_prefix(prefix)
        .is_some_and(|rest| rest.starts_with(b"/"))
}

/// Validates a proposed new local branch name against git ref-name rules,
/// existing local branches, and hierarchical directory/file ref conflicts (AC-035).
pub(crate) fn validate_new_local_branch_name(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_name: &str,
) -> Result<BranchNameValidation, CommandError> {
    if branch_name.is_empty() {
        return Ok(BranchNameValidation::InvalidName {
            branch: branch_name.to_owned(),
            reason: "Branch name cannot be empty.".to_owned(),
        });
    }

    if branch_name.starts_with('-') {
        return Ok(BranchNameValidation::InvalidName {
            branch: branch_name.to_owned(),
            reason: "Branch name cannot start with '-'.".to_owned(),
        });
    }

    if branch_name == "HEAD" {
        return Ok(BranchNameValidation::InvalidName {
            branch: branch_name.to_owned(),
            reason: format!("'{branch_name}' is not a valid branch name."),
        });
    }

    let ref_check = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["check-ref-format", "--branch", branch_name],
    )?;
    if !ref_check.success {
        let raw_reason = combine_output(&ref_check.stdout, &ref_check.stderr);
        let trimmed = raw_reason.trim();
        let reason = trimmed
            .strip_prefix("fatal: ")
            .unwrap_or(trimmed)
            .to_owned();
        let reason = if reason.is_empty() {
            format!("'{branch_name}' is not a valid branch name.")
        } else {
            reason
        };
        return Ok(BranchNameValidation::InvalidName {
            branch: branch_name.to_owned(),
            reason,
        });
    }

    let normalized = String::from_utf8_lossy(
        ref_check
            .stdout
            .strip_suffix(b"\n")
            .unwrap_or(&ref_check.stdout),
    );
    if normalized != branch_name {
        return Ok(BranchNameValidation::InvalidName {
            branch: branch_name.to_owned(),
            reason: format!("'{branch_name}' is not a valid branch name."),
        });
    }

    let full_ref = format!("refs/heads/{branch_name}");
    let show_ref = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["show-ref", "--verify", "--quiet", &full_ref],
    )?;
    if show_ref.success {
        return Ok(BranchNameValidation::AlreadyExists {
            branch: branch_name.to_owned(),
            reason: format!("A local branch named '{branch_name}' already exists."),
        });
    }
    if show_ref.exit_code != Some(1) {
        return Err(CommandError::from_git_failure(
            show_ref.command,
            show_ref.exit_code,
            &show_ref.stdout,
            &show_ref.stderr,
            FailureClass::Other,
        ));
    }

    let existing_output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
    )?;
    let branch_bytes = branch_name.as_bytes();
    for raw_existing in existing_output.stdout.split(|&byte| byte == b'\n') {
        let existing_bytes = raw_existing.strip_suffix(b"\r").unwrap_or(raw_existing);
        if existing_bytes.is_empty() {
            continue;
        }
        if bytes_have_path_prefix(branch_bytes, existing_bytes)
            || bytes_have_path_prefix(existing_bytes, branch_bytes)
        {
            let existing_display = String::from_utf8_lossy(existing_bytes);
            return Ok(BranchNameValidation::InvalidName {
                branch: branch_name.to_owned(),
                reason: format!(
                    "Branch name '{branch_name}' conflicts with existing branch '{existing_display}'."
                ),
            });
        }
    }

    Ok(BranchNameValidation::Valid {
        branch: branch_name.to_owned(),
    })
}

/// Creates a new local branch at `commit_hash` and switches to it without
/// setting upstream tracking (AC-034, AC-035).
pub(crate) fn create_local_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_name: &str,
    commit_hash: &str,
) -> Result<CreateBranchResult, CommandError> {
    if !is_valid_commit_oid(commit_hash) {
        return Err(CommandError::internal(format!(
            "Invalid commit hash '{commit_hash}'."
        )));
    }

    match validate_new_local_branch_name(runner, repo_path, branch_name)? {
        BranchNameValidation::Valid { .. } => {}
        BranchNameValidation::InvalidName { branch, reason } => {
            return Ok(CreateBranchResult::InvalidName { branch, reason });
        }
        BranchNameValidation::AlreadyExists { branch, reason } => {
            return Ok(CreateBranchResult::AlreadyExists { branch, reason });
        }
    }

    let commit_spec = format!("{commit_hash}^{{commit}}");
    let verify_commit = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--verify", "--quiet", &commit_spec],
    )?;
    if !verify_commit.success {
        return Err(CommandError::from_git_failure(
            verify_commit.command,
            verify_commit.exit_code,
            &verify_commit.stdout,
            &verify_commit.stderr,
            FailureClass::Other,
        ));
    }

    let resolved_commit = String::from_utf8_lossy(&verify_commit.stdout)
        .trim()
        .to_owned();
    if !is_valid_commit_oid(&resolved_commit) {
        return Err(CommandError::internal(format!(
            "Commit reference '{commit_hash}' resolved to invalid commit hash '{resolved_commit}'."
        )));
    }

    runner.run_git(
        repo_path,
        GitRunMode::Mutation,
        ["switch", "--no-track", "-c", branch_name, &resolved_commit],
    )?;

    Ok(CreateBranchResult::Created {
        branch: branch_name.to_owned(),
        commit: resolved_commit,
    })
}

enum RefNamespace {
    Heads,
    Remotes,
    Tags,
}

fn split_full_ref_namespace(full_ref_name: &str) -> Result<(RefNamespace, &str), CommandError> {
    if let Some(short) = full_ref_name.strip_prefix("refs/heads/")
        && !short.is_empty()
    {
        return Ok((RefNamespace::Heads, short));
    }
    if let Some(short) = full_ref_name.strip_prefix("refs/remotes/")
        && !short.is_empty()
    {
        return Ok((RefNamespace::Remotes, short));
    }
    if let Some(short) = full_ref_name.strip_prefix("refs/tags/")
        && !short.is_empty()
    {
        return Ok((RefNamespace::Tags, short));
    }
    Err(CommandError::internal(format!(
        "Unsupported ref namespace for reachability count: '{full_ref_name}'."
    )))
}

fn split_raw_ref_namespace(raw_ref: &[u8]) -> Option<(RefNamespace, &[u8])> {
    if let Some(short) = raw_ref.strip_prefix(b"refs/heads/")
        && !short.is_empty()
    {
        return Some((RefNamespace::Heads, short));
    }
    if let Some(short) = raw_ref.strip_prefix(b"refs/remotes/")
        && !short.is_empty()
    {
        return Some((RefNamespace::Remotes, short));
    }
    if let Some(short) = raw_ref.strip_prefix(b"refs/tags/")
        && !short.is_empty()
    {
        return Some((RefNamespace::Tags, short));
    }
    None
}

fn escape_rev_list_glob_exclude_bytes(short_ref: &[u8]) -> OsString {
    let mut bytes = Vec::with_capacity(b"--exclude=".len() + short_ref.len());
    bytes.extend_from_slice(b"--exclude=");
    for &byte in short_ref {
        if matches!(byte, b'\\' | b'*' | b'?' | b'[') {
            bytes.push(b'\\');
        }
        bytes.push(byte);
    }
    OsString::from_vec(bytes)
}

struct NamespaceExcludes {
    heads: Vec<OsString>,
    tags: Vec<OsString>,
    remotes: Vec<OsString>,
}

fn collect_symbolic_aliases_for_target(
    runner: &ProcessRunner,
    repo_path: &Path,
    target_full_ref: &[u8],
) -> Result<NamespaceExcludes, CommandError> {
    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        [
            "for-each-ref",
            "--format=%(refname)%00%(symref)",
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ],
    )?;

    let mut symrefs: HashMap<Vec<u8>, Vec<u8>> = HashMap::new();
    for line in output.stdout.split(|&byte| byte == b'\n') {
        if line.is_empty() {
            continue;
        }
        let Some((raw_ref, raw_target)) = line
            .iter()
            .position(|&byte| byte == b'\0')
            .map(|idx| (&line[..idx], &line[idx + 1..]))
        else {
            continue;
        };
        if raw_target.is_empty() {
            continue;
        }
        symrefs.insert(raw_ref.to_vec(), raw_target.to_vec());
    }

    let mut excludes = NamespaceExcludes {
        heads: Vec::new(),
        tags: Vec::new(),
        remotes: Vec::new(),
    };
    for alias in symrefs.keys() {
        let mut cursor = alias.as_slice();
        let mut visited: HashSet<&[u8]> = HashSet::new();
        let mut points_to_target = false;
        while visited.insert(cursor) {
            let Some(next) = symrefs.get(cursor) else {
                break;
            };
            if next.as_slice() == target_full_ref {
                points_to_target = true;
                break;
            }
            cursor = next.as_slice();
        }
        if !points_to_target {
            continue;
        }
        if let Some((ns, short)) = split_raw_ref_namespace(alias) {
            let arg = escape_rev_list_glob_exclude_bytes(short);
            match ns {
                RefNamespace::Heads => excludes.heads.push(arg),
                RefNamespace::Tags => excludes.tags.push(arg),
                RefNamespace::Remotes => excludes.remotes.push(arg),
            }
        }
    }

    Ok(excludes)
}

/// Counts commits reachable from `full_ref_name` that are not reachable from
/// any other local branch, tag, or remote-tracking ref (AC-036, AC-104, D6).
pub(crate) fn count_commits_only_reachable_from_ref(
    runner: &ProcessRunner,
    repo_path: &Path,
    full_ref_name: &str,
) -> Result<u32, CommandError> {
    let (namespace, short_name) = split_full_ref_namespace(full_ref_name)?;
    let commit_spec = format!("{full_ref_name}^{{commit}}");
    runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--verify", "--quiet", &commit_spec],
    )?;

    let mut excludes =
        collect_symbolic_aliases_for_target(runner, repo_path, full_ref_name.as_bytes())?;
    let primary_exclude = escape_rev_list_glob_exclude_bytes(short_name.as_bytes());
    match namespace {
        RefNamespace::Heads => excludes.heads.push(primary_exclude),
        RefNamespace::Tags => excludes.tags.push(primary_exclude),
        RefNamespace::Remotes => excludes.remotes.push(primary_exclude),
    }

    let mut args: Vec<&OsStr> = vec![
        OsStr::new("rev-list"),
        OsStr::new("--count"),
        OsStr::new(full_ref_name),
        OsStr::new("--not"),
    ];
    args.extend(excludes.heads.iter().map(OsString::as_os_str));
    args.push(OsStr::new("--branches"));
    args.extend(excludes.tags.iter().map(OsString::as_os_str));
    args.push(OsStr::new("--tags"));
    args.extend(excludes.remotes.iter().map(OsString::as_os_str));
    args.push(OsStr::new("--remotes"));
    args.push(OsStr::new("--"));

    let output = runner.run_git(repo_path, GitRunMode::Read, args)?;
    let count_text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    count_text.parse::<u32>().map_err(|error| {
        CommandError::internal(format!(
            "Failed to parse unreachable commit count '{count_text}' for '{full_ref_name}': {error}"
        ))
    })
}

fn ensure_non_empty_branch_name(branch_name: &str) -> Result<(), CommandError> {
    if branch_name.is_empty() {
        return Err(CommandError::internal("Branch name cannot be empty."));
    }
    Ok(())
}

fn read_local_branch_tip_hash(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_name: &str,
) -> Result<String, CommandError> {
    let full_ref = format!("refs/heads/{branch_name}");
    let show_ref = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["show-ref", "--verify", "--quiet", &full_ref],
    )?;
    if !show_ref.success {
        if show_ref.exit_code == Some(1) {
            return Err(CommandError::internal(format!(
                "Local branch '{branch_name}' does not exist."
            )));
        }
        return Err(CommandError::from_git_failure(
            show_ref.command,
            show_ref.exit_code,
            &show_ref.stdout,
            &show_ref.stderr,
            FailureClass::Other,
        ));
    }

    let commit_spec = format!("{full_ref}^{{commit}}");
    let rev_parse = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--verify", "--quiet", &commit_spec],
    )?;
    let tip_hash = String::from_utf8_lossy(&rev_parse.stdout).trim().to_owned();
    if !is_valid_commit_oid(&tip_hash) {
        return Err(CommandError::internal(format!(
            "Branch '{branch_name}' resolved to invalid commit hash '{tip_hash}'."
        )));
    }
    Ok(tip_hash)
}

fn read_current_head_raw_ref(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Option<Vec<u8>>, CommandError> {
    let symref = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["symbolic-ref", "--quiet", "HEAD"],
    )?;
    if symref.success {
        let trimmed = symref.stdout.strip_suffix(b"\n").unwrap_or(&symref.stdout);
        return Ok(Some(trimmed.to_vec()));
    }
    if symref.exit_code == Some(1) {
        return Ok(None);
    }
    Err(CommandError::from_git_failure(
        symref.command,
        symref.exit_code,
        &symref.stdout,
        &symref.stderr,
        FailureClass::Other,
    ))
}

fn read_raw_worktree_branch_refs(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Vec<Option<Vec<u8>>>, CommandError> {
    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["worktree", "list", "--porcelain", "-z"],
    )?;
    let mut branch_refs = Vec::new();
    let mut in_stanza = false;
    let mut current_branch: Option<Vec<u8>> = None;

    for token in output.stdout.split(|&byte| byte == b'\0') {
        if token.is_empty() {
            if in_stanza {
                branch_refs.push(current_branch.take());
                in_stanza = false;
            }
            continue;
        }
        if token.starts_with(b"worktree ") {
            if in_stanza {
                branch_refs.push(current_branch.take());
            }
            in_stanza = true;
            current_branch = None;
            continue;
        }
        if let Some(branch_bytes) = token.strip_prefix(b"branch ") {
            current_branch = (!branch_bytes.is_empty()).then(|| branch_bytes.to_vec());
        }
    }
    if in_stanza {
        branch_refs.push(current_branch);
    }
    Ok(branch_refs)
}

fn resolve_worktree_git_dir(
    runner: &ProcessRunner,
    worktree_path: &Path,
) -> Result<Option<PathBuf>, CommandError> {
    if !worktree_path.is_dir() {
        return Ok(None);
    }
    let output =
        runner.run_git_output(worktree_path, GitRunMode::Read, ["rev-parse", "--git-dir"])?;
    if !output.success {
        return Ok(None);
    }
    let trimmed = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
    let trimmed = trimmed.strip_suffix(b"\r").unwrap_or(trimmed);
    if trimmed.is_empty() {
        return Ok(None);
    }
    let git_dir = PathBuf::from(OsString::from_vec(trimmed.to_vec()));
    Ok(Some(if git_dir.is_absolute() {
        git_dir
    } else {
        worktree_path.join(git_dir)
    }))
}

fn file_matches_raw_line(path: &Path, expected: &[u8]) -> Result<bool, CommandError> {
    match fs::read(path) {
        Ok(bytes) => {
            let trimmed = bytes.strip_suffix(b"\n").unwrap_or(&bytes);
            let trimmed = trimmed.strip_suffix(b"\r").unwrap_or(trimmed);
            Ok(trimmed == expected)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(CommandError::internal(format!(
            "Failed to inspect git state file '{}': {error}",
            path.display()
        ))),
    }
}

fn worktree_uses_branch_in_progress(
    runner: &ProcessRunner,
    worktree_path: &Path,
    branch_name: &str,
    expected_raw_ref: &[u8],
) -> Result<bool, CommandError> {
    let Some(git_dir) = resolve_worktree_git_dir(runner, worktree_path)? else {
        return Ok(false);
    };
    if file_matches_raw_line(
        &git_dir.join("rebase-merge").join("head-name"),
        expected_raw_ref,
    )? {
        return Ok(true);
    }
    if file_matches_raw_line(
        &git_dir.join("rebase-apply").join("head-name"),
        expected_raw_ref,
    )? {
        return Ok(true);
    }
    file_matches_raw_line(&git_dir.join("BISECT_START"), branch_name.as_bytes())
}

/// Any rebase or bisect in the worktree, whatever branch it concerns: removing the
/// worktree drops its state.
fn worktree_has_operation_in_progress(
    runner: &ProcessRunner,
    worktree_path: &Path,
) -> Result<bool, CommandError> {
    let Some(git_dir) = resolve_worktree_git_dir(runner, worktree_path)? else {
        return Ok(false);
    };
    Ok(["rebase-merge", "rebase-apply", "BISECT_START"]
        .iter()
        .any(|state| git_dir.join(state).exists()))
}

fn check_local_branch_delete_refusal(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_name: &str,
) -> Result<Option<DeleteRefusal>, CommandError> {
    let expected_raw_ref = format!("refs/heads/{branch_name}").into_bytes();
    let head_raw_ref = read_current_head_raw_ref(runner, repo_path)?;
    let worktrees = read_worktrees(runner, repo_path)?;
    let raw_worktree_branches = read_raw_worktree_branch_refs(runner, repo_path)?;

    let matches_branch = |index: usize| -> bool {
        raw_worktree_branches
            .get(index)
            .and_then(|entry| entry.as_deref())
            == Some(expected_raw_ref.as_slice())
    };

    let is_current_head = head_raw_ref.as_deref() == Some(expected_raw_ref.as_slice());
    let is_current_worktree = worktrees
        .iter()
        .enumerate()
        .any(|(idx, wt)| wt.is_current && matches_branch(idx));
    let is_current_in_progress =
        worktree_uses_branch_in_progress(runner, repo_path, branch_name, &expected_raw_ref)?;
    if is_current_head || is_current_worktree || is_current_in_progress {
        return Ok(Some(DeleteRefusal::CurrentBranch {
            branch: branch_name.to_owned(),
        }));
    }

    let mut holders = Vec::new();
    for (idx, worktree) in worktrees.iter().enumerate() {
        if worktree.is_current {
            continue;
        }
        let in_progress = if !worktree.is_missing
            && let Some(wt_path) = worktree.path.as_deref()
        {
            worktree_uses_branch_in_progress(
                runner,
                Path::new(wt_path),
                branch_name,
                &expected_raw_ref,
            )?
        } else {
            false
        };
        if matches_branch(idx) || in_progress {
            holders.push((idx, worktree, in_progress));
        }
    }
    let Some(&(idx, worktree, _)) = holders.first() else {
        return Ok(None);
    };

    let present_path = worktree
        .path
        .as_deref()
        .filter(|wt_path| !worktree.is_missing && Path::new(wt_path).is_dir());
    let paradev_lookup = match present_path {
        Some(wt_path) => {
            paradev::find_workspace_for_worktree(runner, repo_path, Path::new(wt_path))
        }
        None => Ok(None),
    };
    // `git worktree list` always lists the main working tree first; it is never removable.
    // A rebase or bisect holds commits the branch does not reach, and a nested worktree
    // would go with the folder.
    let removable = |wt_path: &str| {
        idx > 0
            && !worktree.is_locked
            && !worktree.is_bare
            && holders.len() == 1
            && !worktree_has_operation_in_progress(runner, Path::new(wt_path)).unwrap_or(true)
            && !worktrees.iter().enumerate().any(|(other, entry)| {
                other != idx
                    && entry
                        .path
                        .as_deref()
                        .is_some_and(|path| Path::new(path).starts_with(wt_path))
            })
    };
    let removal = match (present_path, &paradev_lookup) {
        (Some(wt_path), Ok(active)) if removable(wt_path) => {
            worktree_removal(runner, repo_path, branch_name, wt_path, active.as_ref())
        }
        _ => None,
    };

    Ok(Some(DeleteRefusal::CheckedOutInWorktree {
        branch: branch_name.to_owned(),
        worktree_name: worktree.name.clone(),
        worktree_path: worktree.path.clone(),
        worktree_is_missing: worktree.is_missing,
        paradev_workspace: paradev_lookup.ok().flatten(),
        removal,
    }))
}

/// How to remove the worktree at `wt_path` holding `branch_name`: through Paradev
/// when an active or archived workspace for that branch owns it, else through git.
fn worktree_removal(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_name: &str,
    wt_path: &str,
    active: Option<&ParadevWorkspace>,
) -> Option<WorktreeRemoval> {
    let workspace = match active {
        Some(workspace) => Ok(Some(workspace.clone())),
        None => {
            paradev::find_archived_workspace_for_worktree(runner, repo_path, Path::new(wt_path))
        }
    };
    match workspace {
        Ok(Some(workspace)) if workspace.branch.as_deref() == Some(branch_name) => {
            Some(WorktreeRemoval {
                path: wt_path.to_owned(),
                paradev_workspace_id: Some(workspace.id),
            })
        }
        Ok(None) => Some(WorktreeRemoval {
            path: wt_path.to_owned(),
            paradev_workspace_id: None,
        }),
        Ok(Some(_)) | Err(_) => None,
    }
}

/// Inspects a local branch prior to deletion, checking refusals (current branch
/// or checked out in another worktree, with optional Paradev match) and counting
/// commits only reachable from that branch (AC-036, AC-037).
pub(crate) fn inspect_local_branch_delete(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_name: &str,
) -> Result<LocalBranchDeletePlan, CommandError> {
    ensure_non_empty_branch_name(branch_name)?;
    let full_ref = format!("refs/heads/{branch_name}");
    for _ in 0..3 {
        if let Some(refusal) = check_local_branch_delete_refusal(runner, repo_path, branch_name)? {
            let worktree_delete = match &refusal {
                DeleteRefusal::CheckedOutInWorktree {
                    removal: Some(removal),
                    ..
                } => Some(WorktreeDeleteOffer {
                    worktree_path: removal.path.clone(),
                    paradev_workspace_id: removal.paradev_workspace_id.clone(),
                    tip_hash: read_local_branch_tip_hash(runner, repo_path, branch_name)?,
                    unreachable_commit_count: count_commits_only_reachable_from_ref(
                        runner, repo_path, &full_ref,
                    )?,
                }),
                DeleteRefusal::CurrentBranch { .. }
                | DeleteRefusal::CheckedOutInWorktree { removal: None, .. } => None,
            };
            return Ok(refusal.into_plan(worktree_delete));
        }

        let tip_hash = read_local_branch_tip_hash(runner, repo_path, branch_name)?;
        let unreachable_commit_count =
            count_commits_only_reachable_from_ref(runner, repo_path, &full_ref)?;
        let verified_tip = read_local_branch_tip_hash(runner, repo_path, branch_name)?;
        if verified_tip == tip_hash {
            return Ok(LocalBranchDeletePlan::Confirm {
                branch: branch_name.to_owned(),
                tip_hash,
                unreachable_commit_count,
            });
        }
    }

    Err(CommandError::internal(format!(
        "Branch '{branch_name}' changed while inspecting deletion impact; please try again."
    )))
}

static COMMON_DIR_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> = OnceLock::new();

fn acquire_common_dir_lock(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Arc<Mutex<()>>, CommandError> {
    let out = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--git-common-dir"],
    )?;
    let trimmed = out.stdout.strip_suffix(b"\n").unwrap_or(&out.stdout);
    let trimmed = trimmed.strip_suffix(b"\r").unwrap_or(trimmed);
    let common_path = PathBuf::from(OsString::from_vec(trimmed.to_vec()));
    let joined = if common_path.is_absolute() {
        common_path
    } else {
        repo_path.join(common_path)
    };
    let key = fs::canonicalize(&joined).unwrap_or(joined);
    let table = COMMON_DIR_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = table
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    guard.retain(|_, weak| weak.strong_count() > 0);
    if let Some(existing) = guard.get(&key).and_then(Weak::upgrade) {
        return Ok(existing);
    }
    let lock = Arc::new(Mutex::new(()));
    guard.insert(key, Arc::downgrade(&lock));
    Ok(lock)
}

fn remove_branch_config_section(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch: &str,
) -> Option<CommandError> {
    let section = format!("branch.{branch}");
    let cleanup = match runner.run_git_output(
        repo_path,
        GitRunMode::Mutation,
        ["config", "--local", "--remove-section", &section],
    ) {
        Ok(output) => output,
        Err(error) => {
            return Some(CommandError {
                message: format!(
                    "Deleted local branch '{branch}', but failed to remove its git config section: {}",
                    error.message
                ),
                ..error
            });
        }
    };
    if cleanup.success {
        return None;
    }

    if cleanup.exit_code == Some(128)
        && let Ok(list) = runner.run_git_output(
            repo_path,
            GitRunMode::Read,
            ["config", "--local", "--list", "--null"],
        )
        && list.success
    {
        let key_prefix = format!("{section}.").into_bytes();
        let has_branch_keys = list.stdout.split(|&byte| byte == b'\0').any(|record| {
            record
                .split(|&byte| byte == b'\n')
                .next()
                .is_some_and(|key| key.starts_with(&key_prefix))
        });
        if !has_branch_keys {
            return None;
        }
    }

    let mut error = CommandError::from_git_failure(
        cleanup.command,
        cleanup.exit_code,
        &cleanup.stdout,
        &cleanup.stderr,
        FailureClass::Other,
    );
    error.message = format!(
        "Deleted local branch '{branch}', but failed to remove its git config section: {}",
        error.message
    );
    Some(error)
}

fn refusal_result_from_plan(plan: LocalBranchDeletePlan) -> Option<DeleteLocalBranchResult> {
    match plan {
        LocalBranchDeletePlan::RefusedCurrentBranch { branch } => {
            Some(DeleteLocalBranchResult::RefusedCurrentBranch { branch })
        }
        LocalBranchDeletePlan::RefusedCheckedOutInWorktree {
            branch,
            worktree_name,
            worktree_path,
            worktree_is_missing,
            paradev_workspace,
            worktree_delete,
        } => Some(DeleteLocalBranchResult::RefusedCheckedOutInWorktree {
            branch,
            worktree_name,
            worktree_path,
            worktree_is_missing,
            paradev_workspace,
            worktree_delete,
        }),
        LocalBranchDeletePlan::Confirm { .. } => None,
    }
}

/// Deletes a local branch after re-inspecting refusals, branch tip, and
/// unreachable commit count under the mutation lock, and verifying the tip
/// hash atomically in Git's own ref transaction (AC-036, AC-037).
pub(crate) fn delete_local_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_name: &str,
    expected_tip_hash: &str,
    expected_unreachable_commit_count: u32,
) -> Result<DeleteLocalBranchResult, CommandError> {
    let common_lock = acquire_common_dir_lock(runner, repo_path)?;
    let _common_guard = common_lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);

    let plan = inspect_local_branch_delete(runner, repo_path, branch_name)?;
    let (branch, tip_hash, unreachable_commit_count) = match plan {
        LocalBranchDeletePlan::Confirm {
            branch,
            tip_hash,
            unreachable_commit_count,
        } => (branch, tip_hash, unreachable_commit_count),
        other => {
            if let Some(refused) = refusal_result_from_plan(other) {
                return Ok(refused);
            }
            unreachable!("non-Confirm LocalBranchDeletePlan always maps to a refusal");
        }
    };

    if tip_hash != expected_tip_hash
        || unreachable_commit_count != expected_unreachable_commit_count
    {
        return Ok(DeleteLocalBranchResult::ConfirmationChanged {
            branch,
            tip_hash,
            unreachable_commit_count,
        });
    }

    let full_ref = format!("refs/heads/{branch}");
    let update = runner.run_git_output(
        repo_path,
        GitRunMode::Mutation,
        ["update-ref", "-d", "--no-deref", &full_ref, &tip_hash],
    )?;
    if !update.success {
        if let Ok(rechecked) = inspect_local_branch_delete(runner, repo_path, &branch) {
            if let Some(refused) = refusal_result_from_plan(rechecked.clone()) {
                return Ok(refused);
            }
            if let LocalBranchDeletePlan::Confirm {
                branch,
                tip_hash: current_tip,
                unreachable_commit_count: current_count,
            } = rechecked
                && (current_tip != tip_hash || current_count != unreachable_commit_count)
            {
                return Ok(DeleteLocalBranchResult::ConfirmationChanged {
                    branch,
                    tip_hash: current_tip,
                    unreachable_commit_count: current_count,
                });
            }
        }
        return Err(CommandError::from_git_failure(
            update.command,
            update.exit_code,
            &update.stdout,
            &update.stderr,
            FailureClass::Other,
        ));
    }

    // If an external process checked out or began rebasing/bisecting this branch between
    // inspection and `update-ref -d`, restore the deleted ref cleanly (only while still absent)
    // and return the refusal rather than leaving HEAD dangling on a deleted branch.
    if let Some(refusal) = check_local_branch_delete_refusal(runner, repo_path, &branch)? {
        let zero_oid = "0".repeat(tip_hash.len());
        let restore = runner.run_git_output(
            repo_path,
            GitRunMode::Mutation,
            ["update-ref", "--no-deref", &full_ref, &tip_hash, &zero_oid],
        )?;
        if !restore.success {
            return Err(CommandError::from_git_failure(
                restore.command,
                restore.exit_code,
                &restore.stdout,
                &restore.stderr,
                FailureClass::Other,
            ));
        }
        if let Some(refused) = refusal_result_from_plan(refusal.into_plan(None)) {
            return Ok(refused);
        }
    }

    let config_cleanup_error = remove_branch_config_section(runner, repo_path, &branch);

    Ok(DeleteLocalBranchResult::Deleted {
        branch,
        config_cleanup_error,
    })
}

/// Deletes the linked worktree that has `branch_name` checked out, then the
/// branch, discarding the worktree's uncommitted changes and the branch's
/// unreachable commits. Proceeds only while a fresh inspection offers exactly
/// the `expected` deletion the user confirmed, and no Canopy tab has the
/// worktree open. A Paradev workspace is deleted through `paradev`, so its
/// teardown runs; any other worktree through `git worktree remove --force`.
/// The branch is never touched when the worktree removal fails.
pub(crate) fn delete_worktree_and_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_name: &str,
    expected: &WorktreeDeleteOffer,
    is_open_within: impl Fn(&Path) -> bool,
) -> Result<DeleteWorktreeAndBranchResult, CommandError> {
    let plan = inspect_local_branch_delete(runner, repo_path, branch_name)?;
    let LocalBranchDeletePlan::RefusedCheckedOutInWorktree {
        worktree_delete: Some(offer),
        ..
    } = plan
    else {
        return Err(CommandError::internal(format!(
            "Canopy can no longer delete the worktree holding '{branch_name}'. Nothing was deleted."
        )));
    };
    if offer != *expected {
        return Err(CommandError::internal(format!(
            "The worktree or the commits of '{branch_name}' changed since you confirmed. Nothing was deleted."
        )));
    }
    if is_open_within(Path::new(&offer.worktree_path)) {
        return Err(CommandError::internal(format!(
            "A Canopy tab is open on the worktree at {} or a folder inside it. Close that tab, then try again. Nothing was deleted.",
            offer.worktree_path
        )));
    }

    let branch = branch_name.to_owned();
    match &offer.paradev_workspace_id {
        Some(workspace_id) => {
            if let Err(error) = paradev::delete_workspace(runner, repo_path, workspace_id) {
                // Paradev may remove the folder before failing; a record left without its folder
                // would keep the branch undeletable.
                let _ = remove_stale_worktree_record(
                    runner,
                    repo_path,
                    &offer.worktree_path,
                    branch_name,
                );
                return Err(error);
            }
            // Paradev may leave git's record of the worktree, which keeps the branch checked out.
            if let Err(error) =
                remove_stale_worktree_record(runner, repo_path, &offer.worktree_path, branch_name)
            {
                return Ok(DeleteWorktreeAndBranchResult::BranchKept { branch, error });
            }
        }
        None => remove_worktree(runner, repo_path, &offer.worktree_path)?,
    }

    Ok(
        match delete_branch_left_by_worktree(runner, repo_path, branch_name, &offer) {
            Ok(config_cleanup_error) => DeleteWorktreeAndBranchResult::Deleted {
                branch,
                config_cleanup_error,
            },
            // An error after `update-ref -d` can leave the ref gone: say it was kept only when it is.
            Err(error) if local_branch_exists(runner, repo_path, branch_name) => {
                DeleteWorktreeAndBranchResult::BranchKept { branch, error }
            }
            Err(error) => return Err(error),
        },
    )
}

fn remove_worktree(
    runner: &ProcessRunner,
    repo_path: &Path,
    worktree_path: &str,
) -> Result<(), CommandError> {
    runner.run_git(
        repo_path,
        GitRunMode::Mutation,
        ["worktree", "remove", "--force", worktree_path],
    )?;
    Ok(())
}

/// Removes git's record of the deleted worktree once its folder is gone, so no file can
/// be lost. A folder still at that path may be a replacement and is left alone; the
/// branch it holds then stays.
fn remove_stale_worktree_record(
    runner: &ProcessRunner,
    repo_path: &Path,
    worktree_path: &str,
    branch_name: &str,
) -> Result<(), CommandError> {
    if Path::new(worktree_path).exists() {
        return Ok(());
    }
    let expected_ref = format!("refs/heads/{branch_name}");
    let still_listed = read_worktrees(runner, repo_path)?.iter().any(|worktree| {
        worktree.path.as_deref() == Some(worktree_path)
            && worktree.branch_ref.as_deref() == Some(expected_ref.as_str())
    });
    if still_listed {
        remove_worktree(runner, repo_path, worktree_path)?;
    }
    Ok(())
}

fn delete_branch_left_by_worktree(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch: &str,
    offer: &WorktreeDeleteOffer,
) -> Result<Option<CommandError>, CommandError> {
    match delete_local_branch(
        runner,
        repo_path,
        branch,
        &offer.tip_hash,
        offer.unreachable_commit_count,
    )? {
        DeleteLocalBranchResult::Deleted {
            config_cleanup_error,
            ..
        } => Ok(config_cleanup_error),
        DeleteLocalBranchResult::ConfirmationChanged { .. } => Err(CommandError::internal(
            format!("Branch '{branch}' changed while it was being deleted, so it was kept."),
        )),
        DeleteLocalBranchResult::RefusedCurrentBranch { .. }
        | DeleteLocalBranchResult::RefusedCheckedOutInWorktree { .. } => {
            Err(CommandError::internal(format!(
                "Branch '{branch}' is still checked out in a worktree, so it was kept."
            )))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::refs::{HeadState, read_refs};
    use crate::shell_env::{ExecutableKind, PathSource, ResolvedExecutables, ShellEnv};
    use std::ffi::{OsStr, OsString};
    use std::fs;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn detect_git_path() -> PathBuf {
        let env = ShellEnv::detect();
        env.executable(ExecutableKind::Git)
            .expect("git must be installed")
            .to_path_buf()
    }

    fn real_git_runner() -> ProcessRunner {
        runner_with_paradev(None)
    }

    fn runner_with_paradev(paradev: Option<PathBuf>) -> ProcessRunner {
        let env = ShellEnv::with_executables(
            OsString::from("/usr/bin:/bin"),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(detect_git_path()),
                gh: None,
                paradev,
            },
        );
        ProcessRunner::new(Arc::new(env))
    }

    use std::path::PathBuf;

    fn write_fake_paradev(dir: &Path, script_body: &str) -> PathBuf {
        let script_path = dir.join("fake-paradev");
        fs::write(&script_path, format!("#!/bin/sh\n{script_body}\n")).expect("write script");
        let mut perms = fs::metadata(&script_path)
            .expect("script metadata")
            .permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script_path, perms).expect("chmod +x");
        script_path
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
    }

    fn commit_file(
        runner: &ProcessRunner,
        dir: &Path,
        file_name: &str,
        content: &str,
        message: &str,
    ) -> String {
        let file_path = dir.join(file_name);
        if let Some(parent) = file_path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&file_path, content).expect("write file");
        git_run(runner, dir, ["add", file_name]);
        git_run(
            runner,
            dir,
            [
                "-c",
                "user.name=Canopy Test",
                "-c",
                "user.email=test@example.com",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                message,
            ],
        );
        git_run(runner, dir, ["rev-parse", "HEAD"])
    }

    fn list_local_branches(runner: &ProcessRunner, dir: &Path) -> Vec<String> {
        let output = git_run(
            runner,
            dir,
            ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
        );
        output
            .lines()
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn creates_branch_at_older_commit_and_switches_without_tracking() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let c1 = commit_file(&runner, &repo_dir, "a.txt", "1\n", "root");
        let _c2 = commit_file(&runner, &repo_dir, "a.txt", "2\n", "main two");
        git_run(
            &runner,
            &repo_dir,
            ["config", "branch.autoSetupMerge", "always"],
        );

        let result =
            create_local_branch(&runner, &repo_dir, "feat/from-root", &c1).expect("create branch");
        assert_eq!(
            result,
            CreateBranchResult::Created {
                branch: "feat/from-root".to_owned(),
                commit: c1.clone(),
            }
        );

        let (refs, _) = read_refs(&runner, &repo_dir).expect("read refs");
        assert_eq!(
            refs.head,
            HeadState::Branch {
                name: "feat/from-root".to_owned(),
                ref_name: "refs/heads/feat/from-root".to_owned(),
                commit: c1.clone(),
                is_lossy_name: false,
            }
        );
        let created_branch = refs
            .local_branches
            .iter()
            .find(|b| b.name == "feat/from-root")
            .expect("branch must exist");
        assert_eq!(created_branch.target, c1);
        assert_eq!(created_branch.upstream, None);
    }

    #[test]
    fn refuses_invalid_and_duplicate_branch_names_creating_nothing() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let c1 = commit_file(&runner, &repo_dir, "a.txt", "1\n", "root");
        git_run(&runner, &repo_dir, ["checkout", "-b", "topic"]);
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        // Now `@{-1}` resolves in git to `topic` if passed to `git check-ref-format --branch`.

        for invalid in [
            "",
            "-dash",
            "bad name",
            "a..b",
            "a.lock",
            "HEAD",
            "@{-1}",
            "topic/sub",
        ] {
            let validation = validate_new_local_branch_name(&runner, &repo_dir, invalid)
                .expect("validate invalid name");
            assert!(
                matches!(validation, BranchNameValidation::InvalidName { .. }),
                "expected InvalidName for `{invalid}`, got {validation:?}"
            );

            let created = create_local_branch(&runner, &repo_dir, invalid, &c1)
                .expect("create invalid name returns refusal");
            assert!(
                matches!(created, CreateBranchResult::InvalidName { .. }),
                "expected InvalidName for `{invalid}`, got {created:?}"
            );
        }

        let dup_validation = validate_new_local_branch_name(&runner, &repo_dir, "topic")
            .expect("validate duplicate");
        assert!(matches!(
            dup_validation,
            BranchNameValidation::AlreadyExists { .. }
        ));
        let dup_create =
            create_local_branch(&runner, &repo_dir, "topic", &c1).expect("create duplicate");
        assert!(matches!(
            dup_create,
            CreateBranchResult::AlreadyExists { .. }
        ));

        // Verify refs and HEAD are completely untouched.
        assert_eq!(
            list_local_branches(&runner, &repo_dir),
            vec!["main".to_owned(), "topic".to_owned()]
        );
        let head = git_run(&runner, &repo_dir, ["symbolic-ref", "--short", "HEAD"]);
        assert_eq!(head, "main");

        // Literal `@` is valid under Git's ref rules and creates branch `@`.
        assert_eq!(
            validate_new_local_branch_name(&runner, &repo_dir, "@").expect("validate @"),
            BranchNameValidation::Valid {
                branch: "@".to_owned(),
            }
        );
        assert_eq!(
            create_local_branch(&runner, &repo_dir, "@", &c1).expect("create @"),
            CreateBranchResult::Created {
                branch: "@".to_owned(),
                commit: c1,
            }
        );
    }

    fn setup_reachability_test_repo(runner: &ProcessRunner, temp: &TempDir) -> PathBuf {
        let bare_dir = temp.path().join("remote.git");
        fs::create_dir_all(&bare_dir).expect("create bare dir");
        git_run(runner, &bare_dir, ["init", "--bare", "-b", "main"]);

        let repo_dir = temp.path().join("repo");
        init_repo(runner, &repo_dir);
        let c1 = commit_file(runner, &repo_dir, "a.txt", "1\n", "c1");
        git_run(
            runner,
            &repo_dir,
            ["remote", "add", "origin", &bare_dir.to_string_lossy()],
        );
        git_run(runner, &repo_dir, ["push", "-u", "origin", "main"]);

        // 1. Branch with 2 commits of its own -> count = 2.
        git_run(runner, &repo_dir, ["checkout", "-b", "feat/unique"]);
        commit_file(runner, &repo_dir, "u1.txt", "1\n", "u1");
        commit_file(runner, &repo_dir, "u2.txt", "2\n", "u2");

        // 2. Branch with a slash and unicode characters in its name and 1 commit of its own -> count = 1.
        git_run(runner, &repo_dir, ["checkout", "-b", "feat/café-α", &c1]);
        commit_file(runner, &repo_dir, "s1.txt", "1\n", "s1");

        // 3. Branch whose commits are pushed to a remote-tracking ref -> count = 0.
        git_run(runner, &repo_dir, ["checkout", "-b", "feat/pushed", &c1]);
        commit_file(runner, &repo_dir, "p1.txt", "1\n", "p1");
        git_run(runner, &repo_dir, ["push", "origin", "feat/pushed"]);

        // 4. Branch whose commits are covered by a tag -> count = 0.
        git_run(runner, &repo_dir, ["checkout", "-b", "feat/tagged", &c1]);
        let tagged_sha = commit_file(runner, &repo_dir, "t1.txt", "1\n", "t1");
        git_run(
            runner,
            &repo_dir,
            [
                "-c",
                "tag.gpgsign=false",
                "-c",
                "tag.forceSignAnnotated=false",
                "tag",
                "v-keep",
                &tagged_sha,
            ],
        );

        // Include a blob tag to confirm non-commit tags never break `rev-list --tags`.
        let blob_sha = git_run(runner, &repo_dir, ["rev-parse", "HEAD:a.txt"]);
        git_run(
            runner,
            &repo_dir,
            ["-c", "tag.gpgsign=false", "tag", "blob-tag", &blob_sha],
        );

        // 5. Fully merged branch -> count = 0.
        git_run(runner, &repo_dir, ["checkout", "main"]);
        git_run(runner, &repo_dir, ["checkout", "-b", "feat/merged"]);
        commit_file(runner, &repo_dir, "m1.txt", "1\n", "m1");
        git_run(runner, &repo_dir, ["checkout", "main"]);
        git_run(
            runner,
            &repo_dir,
            [
                "-c",
                "user.name=Canopy Test",
                "-c",
                "user.email=test@example.com",
                "-c",
                "commit.gpgsign=false",
                "merge",
                "--no-ff",
                "feat/merged",
                "-m",
                "merge feat/merged",
            ],
        );

        // 6. Remote-only ref with 1 unique commit -> count = 1.
        git_run(runner, &repo_dir, ["checkout", "-b", "remote-only", &c1]);
        commit_file(runner, &repo_dir, "r1.txt", "1\n", "r1");
        git_run(runner, &repo_dir, ["push", "origin", "remote-only"]);
        git_run(runner, &repo_dir, ["checkout", "main"]);
        git_run(runner, &repo_dir, ["branch", "-D", "remote-only"]);

        // 7. Symbolic branch aliases pointing to a branch must not hide its unique commits.
        git_run(
            runner,
            &repo_dir,
            [
                "symbolic-ref",
                "refs/heads/alias-1",
                "refs/heads/feat/unique",
            ],
        );
        git_run(
            runner,
            &repo_dir,
            ["symbolic-ref", "refs/heads/alias-2", "refs/heads/alias-1"],
        );

        repo_dir
    }

    #[test]
    fn counts_commits_only_reachable_from_ref_across_branches_tags_and_remotes() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = setup_reachability_test_repo(&runner, &temp);

        assert_eq!(
            count_commits_only_reachable_from_ref(&runner, &repo_dir, "refs/heads/feat/unique")
                .expect("count unique"),
            2
        );
        assert_eq!(
            count_commits_only_reachable_from_ref(&runner, &repo_dir, "refs/heads/feat/café-α")
                .expect("count unicode branch"),
            1
        );
        assert_eq!(
            count_commits_only_reachable_from_ref(&runner, &repo_dir, "refs/heads/feat/pushed")
                .expect("count pushed"),
            0
        );
        assert_eq!(
            count_commits_only_reachable_from_ref(&runner, &repo_dir, "refs/heads/feat/tagged")
                .expect("count tagged"),
            0
        );
        assert_eq!(
            count_commits_only_reachable_from_ref(&runner, &repo_dir, "refs/heads/feat/merged")
                .expect("count merged"),
            0
        );
        assert_eq!(
            count_commits_only_reachable_from_ref(
                &runner,
                &repo_dir,
                "refs/remotes/origin/remote-only"
            )
            .expect("count remote-only"),
            1
        );
    }

    #[test]
    fn deletes_unmerged_local_branch_and_reports_unreachable_count() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "a.txt", "1\n", "c1");
        git_run(&runner, &repo_dir, ["checkout", "-b", "feat/gone"]);
        let gone_tip = commit_file(&runner, &repo_dir, "b.txt", "2\n", "c2");
        git_run(&runner, &repo_dir, ["checkout", "main"]);

        let plan =
            inspect_local_branch_delete(&runner, &repo_dir, "feat/gone").expect("inspect delete");
        assert_eq!(
            plan,
            LocalBranchDeletePlan::Confirm {
                branch: "feat/gone".to_owned(),
                tip_hash: gone_tip.clone(),
                unreachable_commit_count: 1,
            }
        );

        // Nothing was deleted during inspection.
        assert!(list_local_branches(&runner, &repo_dir).contains(&"feat/gone".to_owned()));

        let deleted = delete_local_branch(&runner, &repo_dir, "feat/gone", &gone_tip, 1)
            .expect("delete local branch");
        assert_eq!(
            deleted,
            DeleteLocalBranchResult::Deleted {
                branch: "feat/gone".to_owned(),
                config_cleanup_error: None,
            }
        );
        assert_eq!(
            list_local_branches(&runner, &repo_dir),
            vec!["main".to_owned()]
        );
    }

    #[test]
    fn revalidates_branch_tip_and_unreachable_count_before_deleting() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let c1 = commit_file(&runner, &repo_dir, "a.txt", "1\n", "c1");
        git_run(&runner, &repo_dir, ["checkout", "-b", "feat/stale"]);
        let c2 = commit_file(&runner, &repo_dir, "b.txt", "2\n", "c2");
        git_run(&runner, &repo_dir, ["branch", "feat/backup", &c2]);
        git_run(&runner, &repo_dir, ["checkout", "main"]);

        // Initially covered by `feat/backup`, so 0 commits would become unreachable.
        let initial_plan =
            inspect_local_branch_delete(&runner, &repo_dir, "feat/stale").expect("inspect");
        assert_eq!(
            initial_plan,
            LocalBranchDeletePlan::Confirm {
                branch: "feat/stale".to_owned(),
                tip_hash: c2.clone(),
                unreachable_commit_count: 0,
            }
        );

        // Removing the backup branch increases the unreachable count -> deletion requires fresh confirmation.
        git_run(&runner, &repo_dir, ["branch", "-D", "feat/backup"]);
        let stale_count = delete_local_branch(&runner, &repo_dir, "feat/stale", &c2, 0)
            .expect("revalidation returns ConfirmationChanged");
        assert_eq!(
            stale_count,
            DeleteLocalBranchResult::ConfirmationChanged {
                branch: "feat/stale".to_owned(),
                tip_hash: c2,
                unreachable_commit_count: 1,
            }
        );
        assert!(list_local_branches(&runner, &repo_dir).contains(&"feat/stale".to_owned()));

        // Advancing the branch tip also requires fresh confirmation instead of deleting unseen commits.
        git_run(&runner, &repo_dir, ["checkout", "feat/stale"]);
        let c3 = commit_file(&runner, &repo_dir, "c.txt", "3\n", "c3");
        git_run(&runner, &repo_dir, ["checkout", &c1]);
        git_run(&runner, &repo_dir, ["checkout", "main"]);

        let stale_tip = delete_local_branch(&runner, &repo_dir, "feat/stale", &c1, 1)
            .expect("revalidation rejects stale tip");
        assert_eq!(
            stale_tip,
            DeleteLocalBranchResult::ConfirmationChanged {
                branch: "feat/stale".to_owned(),
                tip_hash: c3.clone(),
                unreachable_commit_count: 2,
            }
        );
        assert!(list_local_branches(&runner, &repo_dir).contains(&"feat/stale".to_owned()));

        // Confirming with the refreshed impact deletes the branch.
        let confirmed = delete_local_branch(&runner, &repo_dir, "feat/stale", &c3, 2)
            .expect("delete with matching impact succeeds");
        assert_eq!(
            confirmed,
            DeleteLocalBranchResult::Deleted {
                branch: "feat/stale".to_owned(),
                config_cleanup_error: None,
            }
        );
    }

    #[test]
    fn refuses_deleting_current_branch_and_worktree_branch_with_paradev_lookup() {
        let base_runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&base_runner, &repo_dir);
        let head_tip = commit_file(&base_runner, &repo_dir, "a.txt", "1\n", "c1");

        // 1. Current branch is refused without deleting.
        assert_eq!(
            inspect_local_branch_delete(&base_runner, &repo_dir, "main")
                .expect("inspect current branch"),
            LocalBranchDeletePlan::RefusedCurrentBranch {
                branch: "main".to_owned(),
            }
        );
        assert_eq!(
            delete_local_branch(&base_runner, &repo_dir, "main", &head_tip, 0)
                .expect("delete current branch"),
            DeleteLocalBranchResult::RefusedCurrentBranch {
                branch: "main".to_owned(),
            }
        );
        assert!(list_local_branches(&base_runner, &repo_dir).contains(&"main".to_owned()));

        // 2. Branch checked out in another worktree is refused, with Paradev match when present.
        let wt_dir = temp.path().join("wt-feature");
        let wt_str = String::from_utf8_lossy(wt_dir.as_os_str().as_bytes()).into_owned();
        git_run(
            &base_runner,
            &repo_dir,
            ["worktree", "add", "-b", "feat/in-wt", &wt_str],
        );
        let canonical_wt = fs::canonicalize(&wt_dir).expect("canonical wt");
        let canonical_wt_str =
            String::from_utf8_lossy(canonical_wt.as_os_str().as_bytes()).into_owned();

        let match_script = format!(
            r#"printf '[{{"id":"ws-wt","worktreePath":"{canonical_wt_str}","branch":"feat/in-wt","url":"paradev://v2-workspace/ws-wt"}}]\n'"#
        );
        let paradev_runner =
            runner_with_paradev(Some(write_fake_paradev(temp.path(), &match_script)));

        let plan_with_paradev =
            inspect_local_branch_delete(&paradev_runner, &repo_dir, "feat/in-wt")
                .expect("inspect worktree branch");
        assert_eq!(
            plan_with_paradev,
            LocalBranchDeletePlan::RefusedCheckedOutInWorktree {
                branch: "feat/in-wt".to_owned(),
                worktree_name: "wt-feature".to_owned(),
                worktree_path: Some(canonical_wt_str.clone()),
                worktree_is_missing: false,
                paradev_workspace: Some(ParadevWorkspace {
                    id: "ws-wt".to_owned(),
                    worktree_path: canonical_wt_str.clone(),
                    branch: Some("feat/in-wt".to_owned()),
                    url: Some("paradev://v2-workspace/ws-wt".to_owned()),
                }),
                worktree_delete: Some(WorktreeDeleteOffer {
                    worktree_path: canonical_wt_str.clone(),
                    paradev_workspace_id: Some("ws-wt".to_owned()),
                    tip_hash: head_tip.clone(),
                    unreachable_commit_count: 0,
                }),
            }
        );

        let delete_res = delete_local_branch(&base_runner, &repo_dir, "feat/in-wt", &head_tip, 0)
            .expect("delete worktree branch refuses");
        assert_eq!(
            delete_res,
            DeleteLocalBranchResult::RefusedCheckedOutInWorktree {
                branch: "feat/in-wt".to_owned(),
                worktree_name: "wt-feature".to_owned(),
                worktree_path: Some(canonical_wt_str.clone()),
                worktree_is_missing: false,
                paradev_workspace: None,
                worktree_delete: Some(WorktreeDeleteOffer {
                    worktree_path: canonical_wt_str.clone(),
                    paradev_workspace_id: None,
                    tip_hash: head_tip.clone(),
                    unreachable_commit_count: 0,
                }),
            }
        );
        assert!(list_local_branches(&base_runner, &repo_dir).contains(&"feat/in-wt".to_owned()));

        // 3. Missing worktree directory still refuses without Paradev match.
        fs::remove_dir_all(&wt_dir).expect("remove worktree dir");
        let missing_plan = inspect_local_branch_delete(&paradev_runner, &repo_dir, "feat/in-wt")
            .expect("inspect missing worktree branch");
        assert_eq!(
            missing_plan,
            LocalBranchDeletePlan::RefusedCheckedOutInWorktree {
                branch: "feat/in-wt".to_owned(),
                worktree_name: "wt-feature".to_owned(),
                worktree_path: Some(canonical_wt_str),
                worktree_is_missing: true,
                paradev_workspace: None,
                worktree_delete: None,
            }
        );
    }

    #[test]
    fn allows_nbsp_branch_names() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);
        let c1 = commit_file(&runner, &repo_dir, "a.txt", "1\n", "c1");

        // Unicode non-breaking space branch can be created and deleted cleanly.
        let nbsp = "\u{00A0}";
        let created = create_local_branch(&runner, &repo_dir, nbsp, &c1).expect("create nbsp");
        assert_eq!(
            created,
            CreateBranchResult::Created {
                branch: nbsp.to_owned(),
                commit: c1.clone(),
            }
        );
        git_run(&runner, &repo_dir, ["switch", "main"]);
        assert_eq!(
            delete_local_branch(&runner, &repo_dir, nbsp, &c1, 0).expect("delete nbsp"),
            DeleteLocalBranchResult::Deleted {
                branch: nbsp.to_owned(),
                config_cleanup_error: None,
            }
        );
    }

    #[test]
    fn handles_non_utf8_reftable_edges_when_supported() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let reftable_dir = temp.path().join("reftable-repo");
        fs::create_dir_all(&reftable_dir).expect("create reftable dir");
        let init = runner
            .run_git_output(
                &reftable_dir,
                GitRunMode::Mutation,
                ["init", "--ref-format=reftable", "-b", "main"],
            )
            .expect("probe reftable init");
        if !init.success {
            return;
        }
        for args in [
            ["config", "core.hooksPath", "/dev/null"],
            ["config", "user.name", "Canopy Test"],
            ["config", "user.email", "test@example.com"],
            ["config", "commit.gpgsign", "false"],
        ] {
            git_run(&runner, &reftable_dir, args);
        }
        let c1 = commit_file(&runner, &reftable_dir, "a.txt", "1\n", "c1");

        let bad_bytes = b"refs/heads/f\xffo";
        let good_name = "f\u{FFFD}o";
        git_run(&runner, &reftable_dir, ["checkout", "-b", good_name]);
        let good_tip = commit_file(&runner, &reftable_dir, "g.txt", "g\n", "good");
        runner
            .run_git(
                &reftable_dir,
                GitRunMode::Mutation,
                [
                    OsStr::new("symbolic-ref"),
                    OsStr::new("HEAD"),
                    OsStr::from_bytes(bad_bytes),
                ],
            )
            .expect("point HEAD to non-UTF-8 ref");
        runner
            .run_git(
                &reftable_dir,
                GitRunMode::Mutation,
                [
                    OsStr::new("update-ref"),
                    OsStr::from_bytes(bad_bytes),
                    OsStr::new(&c1),
                ],
            )
            .expect("create non-UTF-8 ref");

        let (refs, _) = read_refs(&runner, &reftable_dir).expect("read refs");
        assert!(matches!(
            refs.head,
            HeadState::Branch {
                is_lossy_name: true,
                ..
            }
        ));

        runner
            .run_git(
                &reftable_dir,
                GitRunMode::Mutation,
                [
                    OsStr::new("symbolic-ref"),
                    OsStr::from_bytes(b"refs/heads/alias-\xff"),
                    OsStr::new("refs/heads/f\u{FFFD}o"),
                ],
            )
            .expect("create non-UTF-8 symbolic alias");

        assert_eq!(
            count_commits_only_reachable_from_ref(&runner, &reftable_dir, "refs/heads/f\u{FFFD}o")
                .expect("count excluding non-UTF-8 symbolic alias"),
            1
        );
        assert!(matches!(
            validate_new_local_branch_name(&runner, &reftable_dir, "f\u{FFFD}o/sub")
                .expect("UTF-8 U+FFFD prefix check"),
            BranchNameValidation::InvalidName { .. }
        ));
        assert_eq!(
            delete_local_branch(&runner, &reftable_dir, good_name, &good_tip, 1)
                .expect("non-UTF-8 HEAD does not block valid U+FFFD branch"),
            DeleteLocalBranchResult::Deleted {
                branch: good_name.to_owned(),
                config_cleanup_error: None,
            }
        );

        // Non-UTF-8 branch alone (without UTF-8 U+FFFD sibling) does NOT block `f\u{FFFD}o/sub`.
        assert_eq!(
            validate_new_local_branch_name(&runner, &reftable_dir, "f\u{FFFD}o/sub")
                .expect("non-UTF-8 branch should not block UTF-8 sibling prefix"),
            BranchNameValidation::Valid {
                branch: "f\u{FFFD}o/sub".to_owned(),
            }
        );
    }

    #[test]
    fn creates_from_annotated_tag_returning_peeled_commit_and_handles_rebase_and_config_lock() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        let base = commit_file(&runner, &repo_dir, "f.txt", "base\n", "base");
        git_run(
            &runner,
            &repo_dir,
            ["tag", "-a", "-m", "v1", "v1.0.0", &base],
        );
        let tag_oid = String::from_utf8_lossy(
            &runner
                .run_git(
                    &repo_dir,
                    GitRunMode::Read,
                    ["rev-parse", "refs/tags/v1.0.0"],
                )
                .expect("tag oid")
                .stdout,
        )
        .trim()
        .to_owned();
        let created = create_local_branch(&runner, &repo_dir, "from-tag", &tag_oid)
            .expect("create from tag oid");
        assert_eq!(
            created,
            CreateBranchResult::Created {
                branch: "from-tag".to_owned(),
                commit: base.clone(),
            }
        );
        git_run(&runner, &repo_dir, ["switch", "main"]);

        // Paused rebase refuses deleting `topic` while allowing an unused detached branch.
        git_run(&runner, &repo_dir, ["checkout", "-b", "topic", &base]);
        commit_file(&runner, &repo_dir, "f.txt", "topic\n", "topic");
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "f.txt", "main\n", "main");
        let _ = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["rebase", "main", "topic"])
            .expect("start conflicting rebase");
        let paused_plan =
            inspect_local_branch_delete(&runner, &repo_dir, "topic").expect("paused rebase plan");
        assert_eq!(
            paused_plan,
            LocalBranchDeletePlan::RefusedCurrentBranch {
                branch: "topic".to_owned(),
            }
        );
        let from_tag_delete = delete_local_branch(&runner, &repo_dir, "from-tag", &base, 0)
            .expect("unrelated branch still deletes while detached");
        assert_eq!(
            from_tag_delete,
            DeleteLocalBranchResult::Deleted {
                branch: "from-tag".to_owned(),
                config_cleanup_error: None,
            }
        );
        git_run(&runner, &repo_dir, ["rebase", "--abort"]);
        git_run(&runner, &repo_dir, ["switch", "main"]);

        // Config lock reports cleanup error while ref deletion succeeds.
        git_run(
            &runner,
            &repo_dir,
            ["config", "--local", "branch.topic.description", "keep me"],
        );
        let topic_tip = read_local_branch_tip_hash(&runner, &repo_dir, "topic").expect("topic tip");
        let config_lock = repo_dir.join(".git").join("config.lock");
        fs::write(&config_lock, "").expect("create config.lock");
        let locked_delete = delete_local_branch(&runner, &repo_dir, "topic", &topic_tip, 1)
            .expect("delete succeeds with config cleanup warning");
        let _ = fs::remove_file(&config_lock);
        let DeleteLocalBranchResult::Deleted {
            branch,
            config_cleanup_error: Some(err),
        } = &locked_delete
        else {
            unreachable!("expected Deleted with config_cleanup_error, got {locked_delete:?}");
        };
        assert_eq!(branch, "topic");
        assert!(err.message.contains("Deleted local branch 'topic'"));
    }

    #[test]
    fn serializes_concurrent_deletions_across_linked_worktrees() {
        let runner = Arc::new(real_git_runner());
        let temp = TempDir::new().expect("temp dir");
        let main_wt = temp.path().join("main-wt");
        init_repo(&runner, &main_wt);
        let base = commit_file(&runner, &main_wt, "a.txt", "1\n", "base");
        git_run(&runner, &main_wt, ["checkout", "-b", "topic-a"]);
        let shared_tip = commit_file(&runner, &main_wt, "b.txt", "2\n", "shared");
        git_run(&runner, &main_wt, ["branch", "topic-b", &shared_tip]);
        git_run(&runner, &main_wt, ["checkout", "main"]);

        let linked_wt = temp.path().join("linked-wt");
        git_run(
            &runner,
            &main_wt,
            [
                "worktree",
                "add",
                "--detach",
                linked_wt.to_str().expect("linked path"),
                &base,
            ],
        );

        let r1 = Arc::clone(&runner);
        let p1 = main_wt.clone();
        let t1 = shared_tip.clone();
        let h1 = std::thread::spawn(move || delete_local_branch(&r1, &p1, "topic-a", &t1, 0));

        let r2 = Arc::clone(&runner);
        let p2 = linked_wt.clone();
        let t2 = shared_tip.clone();
        let h2 = std::thread::spawn(move || delete_local_branch(&r2, &p2, "topic-b", &t2, 0));

        let res1 = h1.join().expect("join thread 1").expect("result 1");
        let res2 = h2.join().expect("join thread 2").expect("result 2");

        let deleted_count = [&res1, &res2]
            .into_iter()
            .filter(|res| matches!(res, DeleteLocalBranchResult::Deleted { .. }))
            .count();
        let changed_count = [&res1, &res2]
            .into_iter()
            .filter(|res| {
                matches!(
                    res,
                    DeleteLocalBranchResult::ConfirmationChanged {
                        unreachable_commit_count: 1,
                        ..
                    }
                )
            })
            .count();
        assert_eq!(deleted_count, 1, "res1={res1:?} res2={res2:?}");
        assert_eq!(changed_count, 1, "res1={res1:?} res2={res2:?}");
    }

    struct WorktreeFixture {
        temp: TempDir,
        repo_dir: PathBuf,
        wt_dir: PathBuf,
        wt_str: String,
    }

    /// Repo on `main` plus worktree `feat/in-wt` holding one unpushed commit and
    /// one uncommitted file.
    fn worktree_fixture() -> WorktreeFixture {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);
        commit_file(&runner, &repo_dir, "a.txt", "1\n", "c1");
        let wt_dir = temp.path().join("wt-feature");
        let raw_wt = String::from_utf8_lossy(wt_dir.as_os_str().as_bytes()).into_owned();
        git_run(
            &runner,
            &repo_dir,
            ["worktree", "add", "-b", "feat/in-wt", &raw_wt],
        );
        commit_file(&runner, &wt_dir, "b.txt", "2\n", "unpushed");
        fs::write(wt_dir.join("dirty.txt"), "uncommitted\n").expect("write dirty file");
        let wt_dir = fs::canonicalize(&wt_dir).expect("canonical wt");
        let wt_str = String::from_utf8_lossy(wt_dir.as_os_str().as_bytes()).into_owned();
        WorktreeFixture {
            temp,
            repo_dir,
            wt_dir,
            wt_str,
        }
    }

    impl WorktreeFixture {
        /// The deletion the dialog offers for `feat/in-wt`, as the user would confirm it.
        fn offer(&self, runner: &ProcessRunner) -> WorktreeDeleteOffer {
            match inspect_local_branch_delete(runner, &self.repo_dir, "feat/in-wt")
                .expect("inspect")
            {
                LocalBranchDeletePlan::RefusedCheckedOutInWorktree {
                    worktree_delete: Some(offer),
                    ..
                } => offer,
                other => unreachable!("expected a worktree delete offer, got {other:?}"),
            }
        }

        fn assert_untouched(&self, runner: &ProcessRunner) {
            assert!(self.wt_dir.join("dirty.txt").exists());
            assert!(list_local_branches(runner, &self.repo_dir).contains(&"feat/in-wt".to_owned()));
        }
    }

    fn assert_no_paradev_delete(log: &Path) {
        let logged = fs::read_to_string(log).unwrap_or_default();
        assert!(!logged.contains("ws delete"), "{logged}");
    }

    /// Fake `paradev` that logs its arguments, lists the fixture workspace and
    /// runs `delete_body` for `ws delete ws-wt --local --json`.
    fn fake_paradev_with_delete(
        fx: &WorktreeFixture,
        delete_body: &str,
    ) -> (ProcessRunner, PathBuf) {
        let log = fx.temp.path().join("paradev.log");
        let script = format!(
            r#"printf '%s\n' "$*" >> '{log}'
if [ "$1" = "ws" ] && [ "$2" = "list" ]; then
  printf '[{{"id":"ws-wt","worktreePath":"{wt}","branch":"feat/in-wt"}}]\n'
  exit 0
fi
if [ "$*" = "ws delete ws-wt --local --json" ]; then
{delete_body}
fi
echo "unexpected args: $*" >&2
exit 1"#,
            log = log.display(),
            wt = fx.wt_str,
        );
        let runner = runner_with_paradev(Some(write_fake_paradev(fx.temp.path(), &script)));
        (runner, log)
    }

    const DELETED_JSON: &str =
        r#"printf '{"deleted":["ws-wt"],"notFound":[],"failed":[],"warnings":[]}\n'"#;

    fn delete(
        runner: &ProcessRunner,
        fx: &WorktreeFixture,
        offer: &WorktreeDeleteOffer,
    ) -> Result<DeleteWorktreeAndBranchResult, CommandError> {
        delete_worktree_and_branch(runner, &fx.repo_dir, "feat/in-wt", offer, |_| false)
    }

    fn remove_worktree_script(fx: &WorktreeFixture) -> String {
        format!(
            "  '{}' -C '{}' worktree remove --force '{}' || exit 1",
            detect_git_path().display(),
            fx.repo_dir.display(),
            fx.wt_str
        )
    }

    #[test]
    fn deletes_paradev_workspace_then_branch() {
        let fx = worktree_fixture();
        let (runner, log) = fake_paradev_with_delete(
            &fx,
            &format!(
                "{}\n  {DELETED_JSON}\n  exit 0",
                remove_worktree_script(&fx)
            ),
        );
        let offer = fx.offer(&runner);
        assert_eq!(offer.paradev_workspace_id.as_deref(), Some("ws-wt"));
        assert_eq!(offer.unreachable_commit_count, 1);

        let result = delete(&runner, &fx, &offer).expect("delete workspace and branch");

        assert_eq!(
            result,
            DeleteWorktreeAndBranchResult::Deleted {
                branch: "feat/in-wt".to_owned(),
                config_cleanup_error: None,
            }
        );
        assert!(!fx.wt_dir.exists());
        assert_eq!(list_local_branches(&runner, &fx.repo_dir), vec!["main"]);
        let logged = fs::read_to_string(&log).expect("read log");
        assert!(
            logged.ends_with("ws delete ws-wt --local --json\n"),
            "{logged}"
        );
    }

    #[test]
    fn trusts_paradev_json_over_its_exit_code() {
        let fx = worktree_fixture();
        let (runner, _) = fake_paradev_with_delete(
            &fx,
            &format!(
                "{}\n  {DELETED_JSON}\n  echo 'teardown warning' >&2\n  exit 1",
                remove_worktree_script(&fx)
            ),
        );
        let offer = fx.offer(&runner);

        let result = delete(&runner, &fx, &offer).expect("listed as deleted");

        assert!(
            matches!(result, DeleteWorktreeAndBranchResult::Deleted { .. }),
            "{result:?}"
        );
        assert_eq!(list_local_branches(&runner, &fx.repo_dir), vec!["main"]);
    }

    #[test]
    fn deletes_plain_worktree_then_branch_without_paradev() {
        let fx = worktree_fixture();
        let runner = real_git_runner();
        let offer = fx.offer(&runner);
        assert_eq!(offer.paradev_workspace_id, None);

        let result = delete(&runner, &fx, &offer).expect("delete worktree and branch");

        assert_eq!(
            result,
            DeleteWorktreeAndBranchResult::Deleted {
                branch: "feat/in-wt".to_owned(),
                config_cleanup_error: None,
            }
        );
        assert!(!fx.wt_dir.exists());
        assert_eq!(list_local_branches(&runner, &fx.repo_dir), vec!["main"]);
    }

    #[test]
    fn keeps_worktree_and_branch_when_paradev_does_not_delete_the_workspace() {
        let fx = worktree_fixture();

        // Paradev reports the id as not found and exits non-zero.
        let (not_found, _) = fake_paradev_with_delete(
            &fx,
            r#"  printf '{"deleted":[],"notFound":["ws-wt"],"failed":[],"warnings":[]}\n'
  echo "Error: Not found: no workspace ws-wt" >&2
  exit 1"#,
        );
        let err = delete(&not_found, &fx, &fx.offer(&not_found)).expect_err("not found must fail");
        assert!(err.message.contains("Not found"), "{err:?}");
        fx.assert_untouched(&not_found);

        // Paradev exits 0 without listing the id under `deleted`.
        let (unconfirmed, _) = fake_paradev_with_delete(
            &fx,
            r#"  printf '{"deleted":[],"notFound":[],"failed":[],"warnings":[]}\n'
  exit 0"#,
        );
        let err = delete(&unconfirmed, &fx, &fx.offer(&unconfirmed))
            .expect_err("unconfirmed delete must fail");
        assert!(err.message.contains("did not confirm"), "{err:?}");
        fx.assert_untouched(&unconfirmed);
    }

    #[test]
    fn clears_the_git_record_when_paradev_fails_after_removing_the_folder() {
        let fx = worktree_fixture();
        let (runner, _) = fake_paradev_with_delete(
            &fx,
            &format!(
                "  rm -rf '{}'\n  echo 'teardown failed' >&2\n  exit 1",
                fx.wt_str
            ),
        );
        let offer = fx.offer(&runner);

        let err = delete(&runner, &fx, &offer).expect_err("paradev failure is reported");

        assert!(err.message.contains("teardown failed"), "{err:?}");
        // The branch is no longer held by a worktree, so the plain delete is offered.
        let plan =
            inspect_local_branch_delete(&runner, &fx.repo_dir, "feat/in-wt").expect("inspect");
        assert!(
            matches!(plan, LocalBranchDeletePlan::Confirm { .. }),
            "{plan:?}"
        );
    }

    #[test]
    fn refuses_an_offer_that_changed_since_confirmation() {
        let fx = worktree_fixture();
        let (runner, log) = fake_paradev_with_delete(&fx, "  exit 0");
        let offer = fx.offer(&runner);

        let stale_offers = [
            WorktreeDeleteOffer {
                paradev_workspace_id: None,
                ..offer.clone()
            },
            WorktreeDeleteOffer {
                worktree_path: fx.repo_dir.to_string_lossy().into_owned(),
                ..offer.clone()
            },
        ];
        for stale in &stale_offers {
            let err = delete(&runner, &fx, stale).expect_err("stale offer must fail");
            assert!(err.message.contains("Nothing was deleted"), "{err:?}");
        }

        // A commit made in the worktree after the dialog opened changes the tip.
        commit_file(&runner, &fx.wt_dir, "c.txt", "3\n", "late commit");
        let err = delete(&runner, &fx, &offer).expect_err("moved tip must fail");
        assert!(
            err.message.contains("changed since you confirmed"),
            "{err:?}"
        );

        assert_no_paradev_delete(&log);
        fx.assert_untouched(&runner);
    }

    #[test]
    fn never_offers_the_main_working_tree_or_a_worktree_paradev_could_not_check() {
        let fx = worktree_fixture();
        let canonical_repo = fs::canonicalize(&fx.repo_dir).expect("canonical repo");
        let repo_str = canonical_repo.to_string_lossy().into_owned();

        // From a tab on the linked worktree, `main` sits in the main working tree,
        // which Paradev lists as its project checkout.
        let local_script = format!(
            r#"printf '[{{"id":"ws-local","worktreePath":"{repo_str}","branch":"main"}}]\n'"#
        );
        let runner = runner_with_paradev(Some(write_fake_paradev(fx.temp.path(), &local_script)));
        let plan = inspect_local_branch_delete(&runner, &fx.wt_dir, "main").expect("inspect main");
        assert!(
            matches!(
                &plan,
                LocalBranchDeletePlan::RefusedCheckedOutInWorktree {
                    paradev_workspace: Some(workspace),
                    worktree_delete: None,
                    ..
                } if workspace.id == "ws-local"
            ),
            "{plan:?}"
        );

        // A failing Paradev lookup must not turn a workspace into a plain worktree.
        let failing = runner_with_paradev(Some(write_fake_paradev(
            fx.temp.path(),
            r#"echo "paradev daemon unreachable" >&2; exit 1"#,
        )));
        let plan = inspect_local_branch_delete(&failing, &fx.repo_dir, "feat/in-wt")
            .expect("inspect feat/in-wt");
        assert!(
            matches!(
                &plan,
                LocalBranchDeletePlan::RefusedCheckedOutInWorktree {
                    paradev_workspace: None,
                    worktree_delete: None,
                    ..
                }
            ),
            "{plan:?}"
        );
    }

    #[test]
    fn refuses_to_delete_a_worktree_open_in_a_canopy_tab() {
        let fx = worktree_fixture();
        // A tab on a folder inside the worktree would lose its working copy too.
        let nested = fx.wt_dir.join("sub");
        fs::create_dir(&nested).expect("create nested folder");
        let registry = crate::repositories::registry::RepositoryRegistry::new();
        registry.register_canonical_path(nested);
        let (runner, log) = fake_paradev_with_delete(&fx, "  exit 0");
        let offer = fx.offer(&runner);

        let err = delete_worktree_and_branch(&runner, &fx.repo_dir, "feat/in-wt", &offer, |path| {
            registry.is_open_within(path)
        })
        .expect_err("open worktree must be refused");

        assert!(err.message.contains("A Canopy tab is open"), "{err:?}");
        assert_no_paradev_delete(&log);
        fx.assert_untouched(&runner);
    }

    #[test]
    fn removes_the_git_worktree_record_paradev_leaves_behind() {
        let fx = worktree_fixture();
        // Removing only the folder leaves git's worktree record, which would keep the branch.
        let (runner, _) = fake_paradev_with_delete(
            &fx,
            &format!("  rm -rf '{}'\n  {DELETED_JSON}\n  exit 0", fx.wt_str),
        );
        let offer = fx.offer(&runner);

        let result = delete(&runner, &fx, &offer).expect("workspace delete succeeds");

        assert!(
            matches!(result, DeleteWorktreeAndBranchResult::Deleted { .. }),
            "{result:?}"
        );
        assert_eq!(list_local_branches(&runner, &fx.repo_dir), vec!["main"]);
    }

    #[test]
    fn leaves_a_replacement_worktree_at_the_same_path_alone() {
        let fx = worktree_fixture();
        let git = detect_git_path();
        // Another process recreates a worktree on the same branch at that path before
        // Paradev returns: nothing identifies it as a replacement, so its files must stay.
        let (runner, _) = fake_paradev_with_delete(
            &fx,
            &format!(
                "{}\n  '{git}' -C '{repo}' worktree add -q '{wt}' feat/in-wt >/dev/null 2>&1 || exit 1\n  echo new > '{wt}/new.txt'\n  {DELETED_JSON}\n  exit 0",
                remove_worktree_script(&fx),
                git = git.display(),
                repo = fx.repo_dir.display(),
                wt = fx.wt_str,
            ),
        );
        let offer = fx.offer(&runner);

        let result = delete(&runner, &fx, &offer).expect("workspace delete succeeds");

        assert!(
            matches!(&result, DeleteWorktreeAndBranchResult::BranchKept { error, .. }
                if error.message.contains("still checked out")),
            "{result:?}"
        );
        assert!(fx.wt_dir.join("new.txt").exists());
    }

    #[test]
    fn reports_kept_branch_when_workspace_is_gone_but_branch_delete_fails() {
        let fx = worktree_fixture();
        // The branch moves while the workspace is being deleted.
        let (runner, _) = fake_paradev_with_delete(
            &fx,
            &format!(
                "{}\n  '{}' -C '{}' branch -f feat/in-wt main\n  {DELETED_JSON}\n  exit 0",
                remove_worktree_script(&fx),
                detect_git_path().display(),
                fx.repo_dir.display(),
            ),
        );
        let offer = fx.offer(&runner);

        let result = delete(&runner, &fx, &offer).expect("workspace delete succeeds");

        assert!(
            matches!(
                &result,
                DeleteWorktreeAndBranchResult::BranchKept { branch, error }
                    if branch == "feat/in-wt" && error.message.contains("changed while it was being deleted")
            ),
            "{result:?}"
        );
        assert!(!fx.wt_dir.exists());
        assert!(list_local_branches(&runner, &fx.repo_dir).contains(&"feat/in-wt".to_owned()));
    }

    fn assert_no_offer(runner: &ProcessRunner, fx: &WorktreeFixture) {
        let plan =
            inspect_local_branch_delete(runner, &fx.repo_dir, "feat/in-wt").expect("inspect");
        assert!(
            matches!(
                plan,
                LocalBranchDeletePlan::RefusedCheckedOutInWorktree {
                    worktree_delete: None,
                    ..
                }
            ),
            "{plan:?}"
        );
    }

    #[test]
    fn never_offers_a_worktree_whose_deletion_would_lose_more_than_it_shows() {
        let runner = real_git_runner();
        let raw = |path: &Path| String::from_utf8_lossy(path.as_os_str().as_bytes()).into_owned();

        // The branch is also checked out in a second worktree.
        let fx = worktree_fixture();
        let second = raw(&fx.temp.path().join("wt-second"));
        git_run(
            &runner,
            &fx.repo_dir,
            ["worktree", "add", "--force", &second, "feat/in-wt"],
        );
        assert_no_offer(&runner, &fx);

        // Another worktree lives inside this one's folder.
        let fx = worktree_fixture();
        let nested = raw(&fx.wt_dir.join("nested"));
        git_run(
            &runner,
            &fx.repo_dir,
            ["worktree", "add", "-b", "nested", &nested],
        );
        assert_no_offer(&runner, &fx);

        // A rebase of the branch is in progress there, holding commits the branch does not reach.
        let fx = worktree_fixture();
        git_run(&runner, &fx.wt_dir, ["checkout", "--detach"]);
        let git_dir = git_run(&runner, &fx.wt_dir, ["rev-parse", "--absolute-git-dir"]);
        let rebase_dir = Path::new(git_dir.trim()).join("rebase-merge");
        fs::create_dir(&rebase_dir).expect("create rebase dir");
        fs::write(rebase_dir.join("head-name"), "refs/heads/feat/in-wt\n")
            .expect("write head-name");
        assert_no_offer(&runner, &fx);

        // The worktree sits on the branch while a rebase of another branch is paused there.
        let fx = worktree_fixture();
        let git_dir = git_run(&runner, &fx.wt_dir, ["rev-parse", "--absolute-git-dir"]);
        let rebase_dir = Path::new(git_dir.trim()).join("rebase-merge");
        fs::create_dir(&rebase_dir).expect("create rebase dir");
        fs::write(rebase_dir.join("head-name"), "refs/heads/other\n").expect("write head-name");
        assert_no_offer(&runner, &fx);
    }

    #[test]
    fn deletes_an_archived_paradev_workspace_through_paradev() {
        let fx = worktree_fixture();
        let script = format!(
            r#"if [ "$*" = "ws list --local --json" ]; then echo '[]'; exit 0; fi
if [ "$*" = "ws list --local --archived --json" ]; then
  printf '[{{"id":"ws-arch","worktreePath":"{wt}","branch":"feat/in-wt","archivedAt":"2026-12-26T10:00:00.000Z"}}]\n'
  exit 0
fi
exit 1"#,
            wt = fx.wt_str
        );
        let runner = runner_with_paradev(Some(write_fake_paradev(fx.temp.path(), &script)));

        let offer = fx.offer(&runner);

        assert_eq!(offer.paradev_workspace_id.as_deref(), Some("ws-arch"));
    }
}
