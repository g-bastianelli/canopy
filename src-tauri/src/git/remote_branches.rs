use std::collections::HashSet;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::branches::count_commits_only_reachable_from_ref;
use crate::git::error::{CommandError, FailureClass};
use crate::git::fetch::validate_remote_fetch_config;
use crate::git::history::is_valid_commit_oid;
use crate::git::runner::{GitRunMode, ProcessRunner};

const MAX_SYMREF_HOPS: usize = 8;

/// Inspection result before confirming deletion of a remote branch (AC-104, AC-106).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RemoteBranchDeletePlan {
    #[serde(rename_all = "camelCase")]
    Confirm {
        remote: String,
        branch: String,
        remote_branch: String,
        tip_hash: String,
        unreachable_commit_count: u32,
    },
    #[serde(rename_all = "camelCase")]
    RefusedDefaultBranch { remote: String, branch: String },
}

/// Outcome of deleting a remote branch after confirmation (AC-105, AC-106).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DeleteRemoteBranchResult {
    #[serde(rename_all = "camelCase")]
    Deleted { remote: String, branch: String },
    #[serde(rename_all = "camelCase")]
    ConfirmationChanged {
        remote: String,
        branch: String,
        remote_branch: String,
        tip_hash: String,
        unreachable_commit_count: u32,
    },
    #[serde(rename_all = "camelCase")]
    RefusedDefaultBranch { remote: String, branch: String },
}

/// Verified parameters required to execute `delete_remote_branch` after confirmation.
pub(crate) struct RemoteBranchDeleteExpectation {
    pub(crate) remote_branch: String,
    pub(crate) tip_hash: String,
    pub(crate) unreachable_commit_count: u32,
}

fn ensure_valid_remote_and_branch(remote: &str, branch: &str) -> Result<(), CommandError> {
    if remote.is_empty() || remote.contains('\0') {
        return Err(CommandError::internal("Remote name is invalid or empty."));
    }
    if branch.is_empty() || branch.contains('\0') {
        return Err(CommandError::internal("Branch name is invalid or empty."));
    }
    Ok(())
}

fn split_single_glob(bytes: &[u8]) -> Option<(&[u8], &[u8])> {
    let star = bytes.iter().position(|&byte| byte == b'*')?;
    let (prefix, rest) = (&bytes[..star], &bytes[star + 1..]);
    if rest.contains(&b'*') {
        return None;
    }
    Some((prefix, rest))
}

fn matches_refspec_pattern(pattern: &[u8], candidate: &[u8]) -> bool {
    if !pattern.contains(&b'*') {
        return pattern == candidate;
    }
    let Some((prefix, suffix)) = split_single_glob(pattern) else {
        return false;
    };
    candidate
        .strip_prefix(prefix)
        .and_then(|rest| rest.strip_suffix(suffix))
        .is_some()
}

fn translate_refspec(from_pat: &[u8], to_pat: &[u8], candidate: &[u8]) -> Option<Vec<u8>> {
    if !from_pat.contains(&b'*') && !to_pat.contains(&b'*') {
        return (from_pat == candidate).then(|| to_pat.to_vec());
    }
    let (from_prefix, from_suffix) = split_single_glob(from_pat)?;
    let (to_prefix, to_suffix) = split_single_glob(to_pat)?;
    let captured = candidate
        .strip_prefix(from_prefix)?
        .strip_suffix(from_suffix)?;
    let mut resolved = Vec::with_capacity(to_prefix.len() + captured.len() + to_suffix.len());
    resolved.extend_from_slice(to_prefix);
    resolved.extend_from_slice(captured);
    resolved.extend_from_slice(to_suffix);
    Some(resolved)
}

struct ParsedFetchRefspecs<'a> {
    positives: Vec<(&'a [u8], &'a [u8])>,
    negatives: Vec<&'a [u8]>,
}

fn parse_remote_fetch_refspecs<'a>(
    config_stdout: &'a [u8],
    remote: &str,
) -> ParsedFetchRefspecs<'a> {
    let mut fetch_key = Vec::with_capacity(b"remote..fetch".len() + remote.len());
    fetch_key.extend_from_slice(b"remote.");
    fetch_key.extend_from_slice(remote.as_bytes());
    fetch_key.extend_from_slice(b".fetch");

    let mut positives = Vec::new();
    let mut negatives = Vec::new();

    for entry in config_stdout.split(|&byte| byte == 0) {
        if entry.is_empty() {
            continue;
        }
        let (key_bytes, value_opt) = match entry.iter().position(|&byte| byte == b'\n') {
            Some(pos) => (&entry[..pos], Some(&entry[pos + 1..])),
            None => (entry, None),
        };
        if key_bytes != fetch_key.as_slice() {
            continue;
        }
        let Some(val_bytes) = value_opt else {
            continue;
        };
        if val_bytes.is_empty() {
            continue;
        }
        let without_force = val_bytes.strip_prefix(b"+").unwrap_or(val_bytes);
        if let Some(neg_pattern) = without_force.strip_prefix(b"^") {
            if !neg_pattern.is_empty() {
                negatives.push(neg_pattern);
            }
            continue;
        }
        if let Some(colon_pos) = without_force.iter().position(|&byte| byte == b':') {
            let src = &without_force[..colon_pos];
            let dst = &without_force[colon_pos + 1..];
            if !src.is_empty() && !dst.is_empty() {
                positives.push((src, dst));
            }
        }
    }

    ParsedFetchRefspecs {
        positives,
        negatives,
    }
}

fn is_excluded_by_negative_refspecs(negatives: &[&[u8]], ref_bytes: &[u8]) -> bool {
    negatives
        .iter()
        .any(|pattern| matches_refspec_pattern(pattern, ref_bytes))
}

fn ensure_direct_tracking_ref(
    runner: &ProcessRunner,
    repo_path: &Path,
    tracking_ref: &str,
) -> Result<(), CommandError> {
    let symref = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["symbolic-ref", "--quiet", tracking_ref],
    )?;
    if symref.success {
        return Err(CommandError::internal(format!(
            "Refused remote deletion because `{tracking_ref}` is a symbolic ref."
        )));
    }
    if symref.exit_code == Some(1) {
        return Ok(());
    }
    Err(CommandError::from_git_failure(
        symref.command,
        symref.exit_code,
        &symref.stdout,
        &symref.stderr,
        FailureClass::Other,
    ))
}

enum ResolvedRemoteTarget {
    Branch {
        source_ref: String,
        remote_branch: String,
    },
    RefusedDefaultBranch,
}

fn resolve_remote_target(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &str,
    branch: &str,
    default_tracking_branch: Option<&str>,
) -> Result<ResolvedRemoteTarget, CommandError> {
    let config_output =
        runner.run_git_config_probe(repo_path, None, ["config", "--list", "--null"])?;
    if !config_output.success {
        return Err(CommandError::from_git_failure(
            config_output.command,
            config_output.exit_code,
            &config_output.stdout,
            &config_output.stderr,
            FailureClass::Other,
        ));
    }

    validate_remote_fetch_config(&config_output.stdout, remote.as_bytes())?;

    let tracking_ref = format!("refs/remotes/{remote}/{branch}");
    ensure_direct_tracking_ref(runner, repo_path, &tracking_ref)?;

    let refspecs = parse_remote_fetch_refspecs(&config_output.stdout, remote);
    if is_excluded_by_negative_refspecs(&refspecs.negatives, tracking_ref.as_bytes()) {
        return Err(CommandError::internal(format!(
            "Refused remote deletion because `{tracking_ref}` is excluded by a negative fetch refspec."
        )));
    }

    let mut matched_sources: Vec<Vec<u8>> = Vec::new();
    for &(src, dst) in &refspecs.positives {
        if let Some(source) = translate_refspec(dst, src, tracking_ref.as_bytes())
            && !is_excluded_by_negative_refspecs(&refspecs.negatives, &source)
            && !matched_sources.contains(&source)
        {
            matched_sources.push(source);
        }
    }

    let [source_bytes] = matched_sources.as_slice() else {
        if matched_sources.is_empty() {
            return Err(CommandError::internal(format!(
                "Refused remote deletion because no `remote.{remote}.fetch` refspec maps `{tracking_ref}` to a branch on `{remote}`."
            )));
        }
        return Err(CommandError::internal(format!(
            "Refused remote deletion because multiple `remote.{remote}.fetch` refspecs match `{tracking_ref}`."
        )));
    };

    let source_ref = std::str::from_utf8(source_bytes).map_err(|_| {
        CommandError::internal(format!(
            "Refused remote deletion because `{tracking_ref}` maps to a non-UTF-8 remote ref."
        ))
    })?;
    let Some(remote_branch) = source_ref
        .strip_prefix("refs/heads/")
        .filter(|name| !name.is_empty())
    else {
        return Err(CommandError::internal(format!(
            "Refused remote deletion because `{tracking_ref}` maps to `{source_ref}`, which is not a branch under `refs/heads/`."
        )));
    };

    // Collect every tracking destination mapped from `source_ref` so we detect
    // default-branch aliases, symbolic destinations, and multi-destination ambiguity.
    let mut mapped_destinations: Vec<Vec<u8>> = Vec::new();
    for &(src, dst) in &refspecs.positives {
        if let Some(destination) = translate_refspec(src, dst, source_bytes)
            && !is_excluded_by_negative_refspecs(&refspecs.negatives, &destination)
            && !mapped_destinations.contains(&destination)
        {
            mapped_destinations.push(destination);
        }
    }

    if let Some(default_branch) = default_tracking_branch {
        let default_tracking_ref = format!("refs/remotes/{remote}/{default_branch}");
        if mapped_destinations
            .iter()
            .any(|dst| dst.as_slice() == default_tracking_ref.as_bytes())
        {
            return Ok(ResolvedRemoteTarget::RefusedDefaultBranch);
        }
    }

    if mapped_destinations.len() > 1 {
        return Err(CommandError::internal(format!(
            "Refused remote deletion because multiple tracking refs map to `{source_ref}` on `{remote}`."
        )));
    }

    for dst in &mapped_destinations {
        let dst_str = std::str::from_utf8(dst).map_err(|_| {
            CommandError::internal(format!(
                "Refused remote deletion because `{source_ref}` maps to a non-UTF-8 tracking ref."
            ))
        })?;
        ensure_direct_tracking_ref(runner, repo_path, dst_str)?;
    }

    Ok(ResolvedRemoteTarget::Branch {
        source_ref: source_ref.to_owned(),
        remote_branch: remote_branch.to_owned(),
    })
}

/// Resolves the default branch for `remote` from `refs/remotes/<remote>/HEAD`
/// when that symbolic ref exists (AC-106). Returns `None` when the ref is absent.
pub(crate) fn read_remote_default_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &str,
) -> Result<Option<String>, CommandError> {
    if remote.is_empty() || remote.contains('\0') {
        return Err(CommandError::internal("Remote name is invalid or empty."));
    }

    let head_ref = format!("refs/remotes/{remote}/HEAD");
    let mut current_ref = head_ref;
    let mut visited = HashSet::new();

    for hop in 0..MAX_SYMREF_HOPS {
        if !visited.insert(current_ref.clone()) {
            return Ok(None);
        }

        let output = runner.run_git_output(
            repo_path,
            GitRunMode::Read,
            ["symbolic-ref", "--quiet", &current_ref],
        )?;

        if !output.success {
            if output.exit_code == Some(1) {
                if hop == 0 {
                    return Ok(None);
                }
                break;
            }
            return Err(CommandError::from_git_failure(
                output.command,
                output.exit_code,
                &output.stdout,
                &output.stderr,
                FailureClass::Other,
            ));
        }

        let trimmed = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
        let trimmed = trimmed.strip_suffix(b"\r").unwrap_or(trimmed);
        let next = String::from_utf8_lossy(trimmed).into_owned();
        if next.is_empty() {
            return Ok(None);
        }
        current_ref = next;
    }

    let prefix = format!("refs/remotes/{remote}/");
    if let Some(branch) = current_ref.strip_prefix(&prefix)
        && !branch.is_empty()
        && branch != "HEAD"
    {
        return Ok(Some(branch.to_owned()));
    }

    Ok(None)
}

fn read_remote_branch_tip_hash(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &str,
    branch: &str,
) -> Result<String, CommandError> {
    let full_ref = format!("refs/remotes/{remote}/{branch}");
    let show_ref = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["show-ref", "--verify", "--quiet", &full_ref],
    )?;
    if !show_ref.success {
        if show_ref.exit_code == Some(1) {
            return Err(CommandError::internal(format!(
                "Remote branch '{remote}/{branch}' does not exist."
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
            "Remote branch '{remote}/{branch}' resolved to invalid commit hash '{tip_hash}'."
        )));
    }
    Ok(tip_hash)
}

fn inspect_remote_branch_delete_with_source(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &str,
    branch: &str,
) -> Result<(RemoteBranchDeletePlan, Option<String>), CommandError> {
    ensure_valid_remote_and_branch(remote, branch)?;
    let full_ref = format!("refs/remotes/{remote}/{branch}");

    for _ in 0..3 {
        let default_branch = read_remote_default_branch(runner, repo_path, remote)?;
        if default_branch.as_deref() == Some(branch) {
            return Ok((
                RemoteBranchDeletePlan::RefusedDefaultBranch {
                    remote: remote.to_owned(),
                    branch: branch.to_owned(),
                },
                None,
            ));
        }

        let (source_ref, remote_branch) = match resolve_remote_target(
            runner,
            repo_path,
            remote,
            branch,
            default_branch.as_deref(),
        )? {
            ResolvedRemoteTarget::RefusedDefaultBranch => {
                return Ok((
                    RemoteBranchDeletePlan::RefusedDefaultBranch {
                        remote: remote.to_owned(),
                        branch: branch.to_owned(),
                    },
                    None,
                ));
            }
            ResolvedRemoteTarget::Branch {
                source_ref,
                remote_branch,
            } => (source_ref, remote_branch),
        };

        let tip_hash = read_remote_branch_tip_hash(runner, repo_path, remote, branch)?;
        let unreachable_commit_count =
            count_commits_only_reachable_from_ref(runner, repo_path, &full_ref)?;
        let verified_tip = read_remote_branch_tip_hash(runner, repo_path, remote, branch)?;
        if verified_tip == tip_hash {
            return Ok((
                RemoteBranchDeletePlan::Confirm {
                    remote: remote.to_owned(),
                    branch: branch.to_owned(),
                    remote_branch,
                    tip_hash,
                    unreachable_commit_count,
                },
                Some(source_ref),
            ));
        }
    }

    Err(CommandError::internal(format!(
        "Remote branch '{remote}/{branch}' changed while inspecting deletion impact; please try again."
    )))
}

/// Inspects a remote branch before confirming deletion: refuses the remote's
/// default branch (AC-106), validates the remote's fetch refspec, and counts
/// commits reachable only from this remote-tracking ref (AC-104).
pub(crate) fn inspect_remote_branch_delete(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &str,
    branch: &str,
) -> Result<RemoteBranchDeletePlan, CommandError> {
    let (plan, _) = inspect_remote_branch_delete_with_source(runner, repo_path, remote, branch)?;
    Ok(plan)
}

/// Deletes `branch` on `remote` using
/// `git push --delete --no-follow-tags --no-recurse-submodules --force-with-lease=<src>:<expected_tip> -- <remote> <src>`
/// after verifying default-branch refusal, fetch-refspec safety, and confirmed
/// remote branch/tip/count stability (AC-105, AC-106, AC-093).
pub(crate) fn delete_remote_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &str,
    branch: &str,
    expected: &RemoteBranchDeleteExpectation,
) -> Result<DeleteRemoteBranchResult, CommandError> {
    let (plan, source_ref) =
        inspect_remote_branch_delete_with_source(runner, repo_path, remote, branch)?;
    let (remote, branch, remote_branch, tip_hash, unreachable_commit_count) = match plan {
        RemoteBranchDeletePlan::RefusedDefaultBranch { remote, branch } => {
            return Ok(DeleteRemoteBranchResult::RefusedDefaultBranch { remote, branch });
        }
        RemoteBranchDeletePlan::Confirm {
            remote,
            branch,
            remote_branch,
            tip_hash,
            unreachable_commit_count,
        } => (
            remote,
            branch,
            remote_branch,
            tip_hash,
            unreachable_commit_count,
        ),
    };

    if remote_branch != expected.remote_branch
        || tip_hash != expected.tip_hash
        || unreachable_commit_count != expected.unreachable_commit_count
    {
        return Ok(DeleteRemoteBranchResult::ConfirmationChanged {
            remote,
            branch,
            remote_branch,
            tip_hash,
            unreachable_commit_count,
        });
    }

    let remote_branch_ref = source_ref.ok_or_else(|| {
        CommandError::internal(format!(
            "Failed to resolve source branch ref for '{remote}/{branch}'."
        ))
    })?;
    let lease_arg = format!("--force-with-lease={remote_branch_ref}:{tip_hash}");
    runner.run_git(
        repo_path,
        GitRunMode::Mutation,
        [
            "push",
            "--delete",
            "--no-follow-tags",
            "--no-recurse-submodules",
            &lease_arg,
            "--",
            &remote,
            &remote_branch_ref,
        ],
    )?;

    Ok(DeleteRemoteBranchResult::Deleted { remote, branch })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::refs::read_refs;
    use crate::shell_env::{ExecutableKind, PathSource, ResolvedExecutables, ShellEnv};
    use std::ffi::{OsStr, OsString};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn detect_git_path() -> PathBuf {
        let env = ShellEnv::detect();
        env.executable(ExecutableKind::Git)
            .expect("git must be installed")
            .to_path_buf()
    }

    fn real_git_runner() -> ProcessRunner {
        let env = ShellEnv::with_executables(
            OsString::from("/usr/bin:/bin"),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(detect_git_path()),
                gh: None,
                paradev: None,
            },
        );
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

    fn init_bare_remote(runner: &ProcessRunner, dir: &Path) {
        fs::create_dir_all(dir).expect("create bare remote dir");
        git_run(runner, dir, ["init", "--bare", "-b", "main"]);
    }

    fn init_work_repo(runner: &ProcessRunner, dir: &Path) {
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

    fn clone_from_bare(runner: &ProcessRunner, bare: &Path, dest: &Path) {
        let bare_arg = bare.to_string_lossy().into_owned();
        let dest_arg = dest.to_string_lossy().into_owned();
        let parent = dest.parent().expect("dest parent");
        fs::create_dir_all(parent).expect("create clone parent");
        git_run(runner, parent, ["clone", &bare_arg, &dest_arg]);
        git_run(runner, dest, ["config", "core.hooksPath", "/dev/null"]);
    }

    fn list_remote_heads(runner: &ProcessRunner, bare: &Path) -> Vec<String> {
        let output = git_run(
            runner,
            bare,
            ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
        );
        output
            .lines()
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect()
    }

    fn list_remote_tags(runner: &ProcessRunner, bare: &Path) -> Vec<String> {
        let output = git_run(
            runner,
            bare,
            ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/tags"],
        );
        output
            .lines()
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect()
    }

    fn expect(
        remote_branch: &str,
        tip_hash: &str,
        unreachable_commit_count: u32,
    ) -> RemoteBranchDeleteExpectation {
        RemoteBranchDeleteExpectation {
            remote_branch: remote_branch.to_owned(),
            tip_hash: tip_hash.to_owned(),
            unreachable_commit_count,
        }
    }

    #[test]
    fn deletes_remote_branch_removes_tracking_ref_and_keeps_local_branch_intact() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let bare_dir = temp.path().join("remote.git");
        let seed_dir = temp.path().join("seed");
        let local_dir = temp.path().join("local");

        init_bare_remote(&runner, &bare_dir);
        init_work_repo(&runner, &seed_dir);
        commit_file(&runner, &seed_dir, "base.txt", "1\n", "base");
        let bare_arg = bare_dir.to_string_lossy().into_owned();
        git_run(&runner, &seed_dir, ["remote", "add", "origin", &bare_arg]);
        git_run(&runner, &seed_dir, ["push", "-u", "origin", "main"]);

        git_run(&runner, &seed_dir, ["switch", "-c", "feat/shared"]);
        let shared_tip = commit_file(&runner, &seed_dir, "shared.txt", "2\n", "shared commit");
        git_run(&runner, &seed_dir, ["push", "-u", "origin", "feat/shared"]);

        clone_from_bare(&runner, &bare_dir, &local_dir);
        git_run(
            &runner,
            &local_dir,
            ["switch", "--track", "origin/feat/shared"],
        );
        git_run(&runner, &local_dir, ["switch", "main"]);

        // Enable push.followTags and push.recurseSubmodules=only; deletion must still run cleanly without pushing tags.
        git_run(&runner, &local_dir, ["config", "push.followTags", "true"]);
        git_run(
            &runner,
            &local_dir,
            ["config", "push.recurseSubmodules", "only"],
        );
        git_run(
            &runner,
            &local_dir,
            [
                "-c",
                "user.name=Canopy Test",
                "-c",
                "user.email=test@example.com",
                "tag",
                "-a",
                "v-local-only",
                "-m",
                "local tag",
                "main",
            ],
        );

        let plan = inspect_remote_branch_delete(&runner, &local_dir, "origin", "feat/shared")
            .expect("inspect shared remote branch");
        assert_eq!(
            plan,
            RemoteBranchDeletePlan::Confirm {
                remote: "origin".to_owned(),
                branch: "feat/shared".to_owned(),
                remote_branch: "feat/shared".to_owned(),
                tip_hash: shared_tip.clone(),
                unreachable_commit_count: 0,
            }
        );

        let result = delete_remote_branch(
            &runner,
            &local_dir,
            "origin",
            "feat/shared",
            &expect("feat/shared", &shared_tip, 0),
        )
        .expect("delete remote branch");
        assert_eq!(
            result,
            DeleteRemoteBranchResult::Deleted {
                remote: "origin".to_owned(),
                branch: "feat/shared".to_owned(),
            }
        );

        assert_eq!(
            list_remote_heads(&runner, &bare_dir),
            vec!["main".to_owned()]
        );
        assert!(
            list_remote_tags(&runner, &bare_dir).is_empty(),
            "remote branch delete must pass --no-follow-tags and never push local tags"
        );

        let (refs, _) = read_refs(&runner, &local_dir).expect("read refs");
        assert!(
            refs.remote_branches
                .iter()
                .all(|rb| rb.ref_name != "refs/remotes/origin/feat/shared"),
            "remote-tracking ref must be removed after push --delete"
        );
        let local_feat = refs
            .local_branches
            .iter()
            .find(|lb| lb.name == "feat/shared")
            .expect("local branch must remain intact");
        assert_eq!(local_feat.target, shared_tip);
    }

    #[test]
    fn counts_unique_commits_on_remote_only_branch_and_preserves_same_named_tag() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let bare_dir = temp.path().join("remote.git");
        let seed_dir = temp.path().join("seed");
        let local_dir = temp.path().join("local");

        init_bare_remote(&runner, &bare_dir);
        init_work_repo(&runner, &seed_dir);
        let base_tip = commit_file(&runner, &seed_dir, "base.txt", "1\n", "base");
        let bare_arg = bare_dir.to_string_lossy().into_owned();
        git_run(&runner, &seed_dir, ["remote", "add", "origin", &bare_arg]);
        git_run(&runner, &seed_dir, ["push", "-u", "origin", "main"]);

        git_run(&runner, &seed_dir, ["switch", "-c", "release-1"]);
        commit_file(&runner, &seed_dir, "r1.txt", "1\n", "remote-only 1");
        let tip = commit_file(&runner, &seed_dir, "r2.txt", "2\n", "remote-only 2");
        git_run(&runner, &seed_dir, ["push", "origin", "release-1"]);
        git_run(&runner, &seed_dir, ["tag", "release-1", &base_tip]);
        git_run(
            &runner,
            &seed_dir,
            ["push", "origin", "refs/tags/release-1"],
        );

        clone_from_bare(&runner, &bare_dir, &local_dir);

        let plan = inspect_remote_branch_delete(&runner, &local_dir, "origin", "release-1")
            .expect("inspect remote-only branch");
        assert_eq!(
            plan,
            RemoteBranchDeletePlan::Confirm {
                remote: "origin".to_owned(),
                branch: "release-1".to_owned(),
                remote_branch: "release-1".to_owned(),
                tip_hash: tip.clone(),
                unreachable_commit_count: 2,
            }
        );

        let result = delete_remote_branch(
            &runner,
            &local_dir,
            "origin",
            "release-1",
            &expect("release-1", &tip, 2),
        )
        .expect("delete remote branch");
        assert_eq!(
            result,
            DeleteRemoteBranchResult::Deleted {
                remote: "origin".to_owned(),
                branch: "release-1".to_owned(),
            }
        );

        assert_eq!(
            list_remote_heads(&runner, &bare_dir),
            vec!["main".to_owned()]
        );
        assert_eq!(
            list_remote_tags(&runner, &bare_dir),
            vec!["release-1".to_owned()]
        );
        let (refs, _) = read_refs(&runner, &local_dir).expect("read refs");
        assert!(
            refs.remote_branches
                .iter()
                .all(|rb| rb.ref_name != "refs/remotes/origin/release-1")
        );
    }

    #[test]
    fn default_branch_detection_with_and_without_remote_head() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let bare_dir = temp.path().join("remote.git");
        let seed_dir = temp.path().join("seed");
        let cloned_dir = temp.path().join("cloned");
        let manual_dir = temp.path().join("manual");

        init_bare_remote(&runner, &bare_dir);
        init_work_repo(&runner, &seed_dir);
        let main_tip = commit_file(&runner, &seed_dir, "base.txt", "1\n", "base");
        let bare_arg = bare_dir.to_string_lossy().into_owned();
        git_run(&runner, &seed_dir, ["remote", "add", "origin", &bare_arg]);
        git_run(&runner, &seed_dir, ["push", "-u", "origin", "main"]);

        clone_from_bare(&runner, &bare_dir, &cloned_dir);
        assert_eq!(
            read_remote_default_branch(&runner, &cloned_dir, "origin")
                .expect("read remote default branch"),
            Some("main".to_owned())
        );

        let plan = inspect_remote_branch_delete(&runner, &cloned_dir, "origin", "main")
            .expect("inspect default branch");
        assert_eq!(
            plan,
            RemoteBranchDeletePlan::RefusedDefaultBranch {
                remote: "origin".to_owned(),
                branch: "main".to_owned(),
            }
        );

        let delete_res = delete_remote_branch(
            &runner,
            &cloned_dir,
            "origin",
            "main",
            &expect("main", &main_tip, 0),
        )
        .expect("refuse default branch delete");
        assert_eq!(
            delete_res,
            DeleteRemoteBranchResult::RefusedDefaultBranch {
                remote: "origin".to_owned(),
                branch: "main".to_owned(),
            }
        );
        assert_eq!(
            list_remote_heads(&runner, &bare_dir),
            vec!["main".to_owned()]
        );

        init_work_repo(&runner, &manual_dir);
        git_run(&runner, &manual_dir, ["remote", "add", "origin", &bare_arg]);
        git_run(&runner, &manual_dir, ["fetch", "origin"]);
        let _ = runner.run_git_output(
            &manual_dir,
            GitRunMode::Mutation,
            ["remote", "set-head", "origin", "--delete"],
        );
        assert_eq!(
            read_remote_default_branch(&runner, &manual_dir, "origin")
                .expect("read remote default without HEAD"),
            None
        );
        let manual_plan = inspect_remote_branch_delete(&runner, &manual_dir, "origin", "main")
            .expect("inspect without origin/HEAD");
        assert_eq!(
            manual_plan,
            RemoteBranchDeletePlan::Confirm {
                remote: "origin".to_owned(),
                branch: "main".to_owned(),
                remote_branch: "main".to_owned(),
                tip_hash: main_tip,
                unreachable_commit_count: 1,
            }
        );
    }

    #[test]
    fn returns_confirmation_changed_when_local_tracking_ref_moves_and_rejects_unfetched_server_advance()
     {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let bare_dir = temp.path().join("remote.git");
        let seed_dir = temp.path().join("seed");
        let local_dir = temp.path().join("local");

        init_bare_remote(&runner, &bare_dir);
        init_work_repo(&runner, &seed_dir);
        commit_file(&runner, &seed_dir, "base.txt", "1\n", "base");
        let bare_arg = bare_dir.to_string_lossy().into_owned();
        git_run(&runner, &seed_dir, ["remote", "add", "origin", &bare_arg]);
        git_run(&runner, &seed_dir, ["push", "-u", "origin", "main"]);

        git_run(&runner, &seed_dir, ["switch", "-c", "feat/moving"]);
        let old_tip = commit_file(&runner, &seed_dir, "m.txt", "1\n", "first");
        git_run(&runner, &seed_dir, ["push", "origin", "feat/moving"]);

        clone_from_bare(&runner, &bare_dir, &local_dir);

        let new_tip = commit_file(&runner, &seed_dir, "m.txt", "2\n", "second");
        git_run(&runner, &seed_dir, ["push", "origin", "feat/moving"]);

        let lease_err = delete_remote_branch(
            &runner,
            &local_dir,
            "origin",
            "feat/moving",
            &expect("feat/moving", &old_tip, 1),
        )
        .expect_err("unfetched server advance must be rejected by --force-with-lease");
        assert_eq!(lease_err.failure_class, FailureClass::Other);
        assert!(list_remote_heads(&runner, &bare_dir).contains(&"feat/moving".to_owned()));

        git_run(&runner, &local_dir, ["fetch", "origin"]);
        let result = delete_remote_branch(
            &runner,
            &local_dir,
            "origin",
            "feat/moving",
            &expect("feat/moving", &old_tip, 1),
        )
        .expect("stale confirmation check");
        assert_eq!(
            result,
            DeleteRemoteBranchResult::ConfirmationChanged {
                remote: "origin".to_owned(),
                branch: "feat/moving".to_owned(),
                remote_branch: "feat/moving".to_owned(),
                tip_hash: new_tip,
                unreachable_commit_count: 2,
            }
        );
        assert!(list_remote_heads(&runner, &bare_dir).contains(&"feat/moving".to_owned()));
    }

    fn setup_bare_seed_with_main(
        runner: &ProcessRunner,
        temp: &TempDir,
    ) -> (PathBuf, PathBuf, String, String) {
        let bare_dir = temp.path().join("remote.git");
        let seed_dir = temp.path().join("seed");
        init_bare_remote(runner, &bare_dir);
        init_work_repo(runner, &seed_dir);
        let main_tip = commit_file(runner, &seed_dir, "base.txt", "1\n", "base");
        let bare_arg = bare_dir.to_string_lossy().into_owned();
        git_run(runner, &seed_dir, ["remote", "add", "origin", &bare_arg]);
        git_run(runner, &seed_dir, ["push", "-u", "origin", "main"]);
        (bare_dir, seed_dir, bare_arg, main_tip)
    }

    #[test]
    fn handles_empty_wildcard_custom_refspec_and_confirms_remote_branch() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let (bare_dir, seed_dir, bare_arg, main_tip) = setup_bare_seed_with_main(&runner, &temp);
        let local_dir = temp.path().join("local");

        git_run(&runner, &seed_dir, ["switch", "-c", "release"]);
        let release_tip = commit_file(&runner, &seed_dir, "rel.txt", "1\n", "release commit");
        git_run(&runner, &seed_dir, ["push", "origin", "release"]);
        git_run(
            &runner,
            &seed_dir,
            [
                "push",
                "origin",
                &format!("{release_tip}:refs/heads/stable"),
            ],
        );

        init_work_repo(&runner, &local_dir);
        git_run(&runner, &local_dir, ["remote", "add", "origin", &bare_arg]);
        // Partial wildcard with empty match (`release* -> stable*`) maps `origin/stable` -> `refs/heads/release`.
        git_run(
            &runner,
            &local_dir,
            [
                "config",
                "remote.origin.fetch",
                "+refs/heads/release*:refs/remotes/origin/stable*",
            ],
        );
        git_run(&runner, &local_dir, ["fetch", "origin"]);
        git_run(&runner, &local_dir, ["branch", "local-work", &main_tip]);

        let custom_plan = inspect_remote_branch_delete(&runner, &local_dir, "origin", "stable")
            .expect("inspect custom refspec");
        assert_eq!(
            custom_plan,
            RemoteBranchDeletePlan::Confirm {
                remote: "origin".to_owned(),
                branch: "stable".to_owned(),
                remote_branch: "release".to_owned(),
                tip_hash: release_tip.clone(),
                unreachable_commit_count: 1,
            }
        );

        let changed = delete_remote_branch(
            &runner,
            &local_dir,
            "origin",
            "stable",
            &expect("stable", &release_tip, 1),
        )
        .expect("mismatch remote_branch returns ConfirmationChanged");
        assert_eq!(
            changed,
            DeleteRemoteBranchResult::ConfirmationChanged {
                remote: "origin".to_owned(),
                branch: "stable".to_owned(),
                remote_branch: "release".to_owned(),
                tip_hash: release_tip.clone(),
                unreachable_commit_count: 1,
            }
        );

        let deleted = delete_remote_branch(
            &runner,
            &local_dir,
            "origin",
            "stable",
            &expect("release", &release_tip, 1),
        )
        .expect("custom refspec deletes mapped source branch");
        assert_eq!(
            deleted,
            DeleteRemoteBranchResult::Deleted {
                remote: "origin".to_owned(),
                branch: "stable".to_owned(),
            }
        );
        let remaining_heads = list_remote_heads(&runner, &bare_dir);
        assert!(!remaining_heads.contains(&"release".to_owned()));
        assert!(remaining_heads.contains(&"stable".to_owned()));
    }

    #[test]
    fn handles_negative_fetch_refspec_exclusion() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let (bare_dir, seed_dir, bare_arg, main_tip) = setup_bare_seed_with_main(&runner, &temp);
        let local_dir = temp.path().join("local");

        git_run(&runner, &seed_dir, ["switch", "-c", "release"]);
        let release_tip = commit_file(&runner, &seed_dir, "rel.txt", "1\n", "release commit");
        git_run(
            &runner,
            &seed_dir,
            [
                "push",
                "origin",
                &format!("{release_tip}:refs/heads/stable"),
            ],
        );
        git_run(&runner, &seed_dir, ["switch", "-c", "feature"]);
        let feature_tip = commit_file(&runner, &seed_dir, "feat.txt", "1\n", "feature commit");
        git_run(&runner, &seed_dir, ["push", "origin", "feature"]);

        // Negative refspec (`^refs/heads/stable`) excludes `stable` from `stable*`, so explicit
        // `refs/heads/feature:refs/remotes/origin/stable` resolves `origin/stable` uniquely to `feature`.
        init_work_repo(&runner, &local_dir);
        git_run(&runner, &local_dir, ["remote", "add", "origin", &bare_arg]);
        git_run(&runner, &local_dir, ["fetch", "origin", "main"]);
        git_run(&runner, &local_dir, ["branch", "local-work", &main_tip]);
        git_run(
            &runner,
            &local_dir,
            [
                "config",
                "remote.origin.fetch",
                "+refs/heads/stable*:refs/remotes/origin/stable*",
            ],
        );
        git_run(
            &runner,
            &local_dir,
            [
                "config",
                "--add",
                "remote.origin.fetch",
                "^refs/heads/stable",
            ],
        );
        git_run(
            &runner,
            &local_dir,
            [
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/heads/feature:refs/remotes/origin/stable",
            ],
        );
        git_run(&runner, &local_dir, ["fetch", "origin"]);
        let neg_plan = inspect_remote_branch_delete(&runner, &local_dir, "origin", "stable")
            .expect("negative refspec excludes stable and resolves feature");
        assert_eq!(
            neg_plan,
            RemoteBranchDeletePlan::Confirm {
                remote: "origin".to_owned(),
                branch: "stable".to_owned(),
                remote_branch: "feature".to_owned(),
                tip_hash: feature_tip,
                unreachable_commit_count: 2,
            }
        );
        assert!(list_remote_heads(&runner, &bare_dir).contains(&"feature".to_owned()));
    }

    #[test]
    fn refuses_symbolic_tracking_refs_and_default_branch_aliases() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let (bare_dir, _seed_dir, _bare_arg, main_tip) = setup_bare_seed_with_main(&runner, &temp);
        let local_dir = temp.path().join("local");

        clone_from_bare(&runner, &bare_dir, &local_dir);
        git_run(&runner, &local_dir, ["branch", "local-work", &main_tip]);

        // Symbolic tracking ref pointing to a local branch must be refused without touching local branch.
        git_run(
            &runner,
            &local_dir,
            [
                "symbolic-ref",
                "refs/remotes/origin/sym-alias",
                "refs/heads/local-work",
            ],
        );
        let sym_err = inspect_remote_branch_delete(&runner, &local_dir, "origin", "sym-alias")
            .expect_err("symbolic tracking ref must be refused");
        assert!(sym_err.message.contains("symbolic ref"));

        // Multiple tracking aliases for `refs/heads/main` (one being origin/HEAD's target) must refuse alias as default branch.
        git_run(
            &runner,
            &local_dir,
            [
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/main",
            ],
        );
        git_run(
            &runner,
            &local_dir,
            [
                "config",
                "remote.origin.fetch",
                "+refs/heads/main:refs/remotes/origin/main",
            ],
        );
        git_run(
            &runner,
            &local_dir,
            [
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/heads/main:refs/remotes/origin/main-alias",
            ],
        );
        git_run(
            &runner,
            &local_dir,
            ["update-ref", "refs/remotes/origin/main-alias", &main_tip],
        );
        let alias_default_plan =
            inspect_remote_branch_delete(&runner, &local_dir, "origin", "main-alias")
                .expect("alias pointing to default source refuses as default branch");
        assert_eq!(
            alias_default_plan,
            RemoteBranchDeletePlan::RefusedDefaultBranch {
                remote: "origin".to_owned(),
                branch: "main-alias".to_owned(),
            }
        );
    }

    #[test]
    fn refuses_multi_tracking_aliases_and_unsafe_local_destinations() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let (bare_dir, _seed_dir, _bare_arg, main_tip) = setup_bare_seed_with_main(&runner, &temp);
        let local_dir = temp.path().join("local");

        clone_from_bare(&runner, &bare_dir, &local_dir);
        git_run(&runner, &local_dir, ["branch", "local-work", &main_tip]);

        // Multiple tracking refs for a non-default source branch must be refused.
        git_run(
            &runner,
            &local_dir,
            [
                "config",
                "remote.origin.fetch",
                "+refs/heads/topic:refs/remotes/origin/topic-a",
            ],
        );
        git_run(
            &runner,
            &local_dir,
            [
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/heads/topic:refs/remotes/origin/topic-b",
            ],
        );
        git_run(
            &runner,
            &local_dir,
            ["update-ref", "refs/remotes/origin/topic-a", &main_tip],
        );
        let multi_err = inspect_remote_branch_delete(&runner, &local_dir, "origin", "topic-a")
            .expect_err("multiple tracking refs for same source must be refused");
        assert!(multi_err.message.contains("multiple tracking refs"));

        // Unsafe fetch refspec targeting `refs/heads/local-work` must be refused before any push.
        git_run(
            &runner,
            &local_dir,
            [
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/heads/stable:refs/heads/local-work",
            ],
        );
        let unsafe_err = inspect_remote_branch_delete(&runner, &local_dir, "origin", "topic-a")
            .expect_err("unsafe fetch refspec targeting local refs must be refused");
        assert!(unsafe_err.message.contains("outside `refs/remotes/`"));
        let (refs, _) = read_refs(&runner, &local_dir).expect("read refs");
        assert!(
            refs.local_branches.iter().any(|lb| lb.name == "local-work"),
            "local branch must remain untouched"
        );
    }

    #[test]
    fn reports_remote_hook_refusal_with_git_message_and_command_without_fetch() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let bare_dir = temp.path().join("remote.git");
        let seed_dir = temp.path().join("seed");
        let local_dir = temp.path().join("local");

        init_bare_remote(&runner, &bare_dir);
        init_work_repo(&runner, &seed_dir);
        commit_file(&runner, &seed_dir, "base.txt", "1\n", "base");
        let bare_arg = bare_dir.to_string_lossy().into_owned();
        git_run(&runner, &seed_dir, ["remote", "add", "origin", &bare_arg]);
        git_run(&runner, &seed_dir, ["push", "-u", "origin", "main"]);

        git_run(&runner, &seed_dir, ["switch", "-c", "feat/protected"]);
        let tip = commit_file(&runner, &seed_dir, "p.txt", "1\n", "protected commit");
        git_run(&runner, &seed_dir, ["push", "origin", "feat/protected"]);

        clone_from_bare(&runner, &bare_dir, &local_dir);

        git_run(&runner, &seed_dir, ["switch", "-c", "feat/unfetched"]);
        commit_file(&runner, &seed_dir, "u.txt", "1\n", "unfetched");
        git_run(&runner, &seed_dir, ["push", "origin", "feat/unfetched"]);

        let hooks_dir = bare_dir.join("hooks");
        fs::create_dir_all(&hooks_dir).expect("create hooks dir");
        git_run(
            &runner,
            &bare_dir,
            ["config", "core.hooksPath", &hooks_dir.to_string_lossy()],
        );
        let hook_path = hooks_dir.join("pre-receive");
        fs::write(
            &hook_path,
            "#!/bin/sh\necho 'deletion refused by remote policy' >&2\nexit 1\n",
        )
        .expect("write hook");
        let mut perms = fs::metadata(&hook_path)
            .expect("hook metadata")
            .permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&hook_path, perms).expect("chmod hook");

        let err = delete_remote_branch(
            &runner,
            &local_dir,
            "origin",
            "feat/protected",
            &expect("feat/protected", &tip, 1),
        )
        .expect_err("hook refusal must return CommandError");
        assert_eq!(err.failure_class, FailureClass::Other);
        assert!(
            err.output.contains("deletion refused by remote policy"),
            "expected hook output, got: {}",
            err.output
        );
        let cmd = err.command.as_deref().expect("command string");
        assert!(
            cmd.contains("git push --delete --no-follow-tags --no-recurse-submodules")
                && cmd.contains("origin refs/heads/feat/protected"),
            "unexpected command string: {cmd}"
        );

        let (refs, _) = read_refs(&runner, &local_dir).expect("read refs");
        assert!(
            refs.remote_branches
                .iter()
                .any(|rb| rb.ref_name == "refs/remotes/origin/feat/protected"),
            "tracking ref must remain after failed delete"
        );
        assert!(
            refs.remote_branches
                .iter()
                .all(|rb| rb.ref_name != "refs/remotes/origin/feat/unfetched"),
            "failed remote delete must not fetch"
        );
    }
}
