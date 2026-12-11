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
        tip_hash: String,
        unreachable_commit_count: u32,
    },
    #[serde(rename_all = "camelCase")]
    RefusedDefaultBranch { remote: String, branch: String },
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

fn match_refspec_source_for_tracking_ref(spec: &[u8], tracking_ref: &[u8]) -> Option<Vec<u8>> {
    let without_force = spec.strip_prefix(b"+").unwrap_or(spec);
    if without_force.starts_with(b"^") {
        return None;
    }
    let colon_pos = without_force.iter().position(|&byte| byte == b':')?;
    let src = &without_force[..colon_pos];
    let dst = &without_force[colon_pos + 1..];
    if src.is_empty() || dst.is_empty() {
        return None;
    }

    if !dst.contains(&b'*') && !src.contains(&b'*') {
        return (dst == tracking_ref).then(|| src.to_vec());
    }

    let (dst_prefix, dst_suffix) = split_single_glob(dst)?;
    let (src_prefix, src_suffix) = split_single_glob(src)?;
    let rest = tracking_ref.strip_prefix(dst_prefix)?;
    let captured = rest.strip_suffix(dst_suffix)?;
    if captured.is_empty() {
        return None;
    }

    let mut resolved = Vec::with_capacity(src_prefix.len() + captured.len() + src_suffix.len());
    resolved.extend_from_slice(src_prefix);
    resolved.extend_from_slice(captured);
    resolved.extend_from_slice(src_suffix);
    Some(resolved)
}

fn resolve_remote_source_branch_ref(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &str,
    branch: &str,
) -> Result<String, CommandError> {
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

    let mut fetch_key = Vec::with_capacity(b"remote..fetch".len() + remote.len());
    fetch_key.extend_from_slice(b"remote.");
    fetch_key.extend_from_slice(remote.as_bytes());
    fetch_key.extend_from_slice(b".fetch");

    let tracking_ref = format!("refs/remotes/{remote}/{branch}");
    let mut matched_sources: Vec<Vec<u8>> = Vec::new();

    for entry in config_output.stdout.split(|&byte| byte == 0) {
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
        if let Some(source) =
            match_refspec_source_for_tracking_ref(val_bytes, tracking_ref.as_bytes())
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
    if source_ref
        .strip_prefix("refs/heads/")
        .is_none_or(str::is_empty)
    {
        return Err(CommandError::internal(format!(
            "Refused remote deletion because `{tracking_ref}` maps to `{source_ref}`, which is not a branch under `refs/heads/`."
        )));
    }

    Ok(source_ref.to_owned())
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
        if let Some(default_branch) = read_remote_default_branch(runner, repo_path, remote)?
            && default_branch == branch
        {
            return Ok((
                RemoteBranchDeletePlan::RefusedDefaultBranch {
                    remote: remote.to_owned(),
                    branch: branch.to_owned(),
                },
                None,
            ));
        }

        let source_ref = resolve_remote_source_branch_ref(runner, repo_path, remote, branch)?;
        let tip_hash = read_remote_branch_tip_hash(runner, repo_path, remote, branch)?;
        let unreachable_commit_count =
            count_commits_only_reachable_from_ref(runner, repo_path, &full_ref)?;
        let verified_tip = read_remote_branch_tip_hash(runner, repo_path, remote, branch)?;
        if verified_tip == tip_hash {
            return Ok((
                RemoteBranchDeletePlan::Confirm {
                    remote: remote.to_owned(),
                    branch: branch.to_owned(),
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
/// `git push --delete --no-follow-tags --force-with-lease=<src>:<expected_tip> -- <remote> <src>`
/// after verifying default-branch refusal, fetch-refspec safety, and tip/count
/// stability (AC-105, AC-106, AC-093).
pub(crate) fn delete_remote_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &str,
    branch: &str,
    expected_tip_hash: &str,
    expected_unreachable_commit_count: u32,
) -> Result<DeleteRemoteBranchResult, CommandError> {
    let (plan, source_ref) =
        inspect_remote_branch_delete_with_source(runner, repo_path, remote, branch)?;
    let (remote, branch, tip_hash, unreachable_commit_count) = match plan {
        RemoteBranchDeletePlan::RefusedDefaultBranch { remote, branch } => {
            return Ok(DeleteRemoteBranchResult::RefusedDefaultBranch { remote, branch });
        }
        RemoteBranchDeletePlan::Confirm {
            remote,
            branch,
            tip_hash,
            unreachable_commit_count,
        } => (remote, branch, tip_hash, unreachable_commit_count),
    };

    if tip_hash != expected_tip_hash
        || unreachable_commit_count != expected_unreachable_commit_count
    {
        return Ok(DeleteRemoteBranchResult::ConfirmationChanged {
            remote,
            branch,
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

        // Enable push.followTags and add an annotated tag on main; deletion must NOT push it.
        git_run(&runner, &local_dir, ["config", "push.followTags", "true"]);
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
                tip_hash: shared_tip.clone(),
                unreachable_commit_count: 0,
            }
        );

        let result =
            delete_remote_branch(&runner, &local_dir, "origin", "feat/shared", &shared_tip, 0)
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
                tip_hash: tip.clone(),
                unreachable_commit_count: 2,
            }
        );

        let result = delete_remote_branch(&runner, &local_dir, "origin", "release-1", &tip, 2)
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

        let delete_res = delete_remote_branch(&runner, &cloned_dir, "origin", "main", &main_tip, 0)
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

        // Server moves ahead while local_dir has NOT fetched: force-with-lease must reject!
        let new_tip = commit_file(&runner, &seed_dir, "m.txt", "2\n", "second");
        git_run(&runner, &seed_dir, ["push", "origin", "feat/moving"]);

        let lease_err =
            delete_remote_branch(&runner, &local_dir, "origin", "feat/moving", &old_tip, 1)
                .expect_err("unfetched server advance must be rejected by --force-with-lease");
        assert_eq!(lease_err.failure_class, FailureClass::Other);
        assert!(list_remote_heads(&runner, &bare_dir).contains(&"feat/moving".to_owned()));

        // Once fetched, stale confirmation reports ConfirmationChanged cleanly.
        git_run(&runner, &local_dir, ["fetch", "origin"]);
        let result =
            delete_remote_branch(&runner, &local_dir, "origin", "feat/moving", &old_tip, 1)
                .expect("stale confirmation check");
        assert_eq!(
            result,
            DeleteRemoteBranchResult::ConfirmationChanged {
                remote: "origin".to_owned(),
                branch: "feat/moving".to_owned(),
                tip_hash: new_tip,
                unreachable_commit_count: 2,
            }
        );
        assert!(list_remote_heads(&runner, &bare_dir).contains(&"feat/moving".to_owned()));
    }

    #[test]
    fn resolves_custom_fetch_refspec_and_refuses_unsafe_local_ref_destination() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let bare_dir = temp.path().join("remote.git");
        let seed_dir = temp.path().join("seed");
        let local_dir = temp.path().join("local");

        init_bare_remote(&runner, &bare_dir);
        init_work_repo(&runner, &seed_dir);
        let main_tip = commit_file(&runner, &seed_dir, "base.txt", "1\n", "base");
        let bare_arg = bare_dir.to_string_lossy().into_owned();
        git_run(&runner, &seed_dir, ["remote", "add", "origin", &bare_arg]);
        git_run(&runner, &seed_dir, ["push", "-u", "origin", "main"]);

        git_run(&runner, &seed_dir, ["switch", "-c", "release"]);
        let release_tip = commit_file(&runner, &seed_dir, "rel.txt", "1\n", "release commit");
        git_run(&runner, &seed_dir, ["push", "origin", "release"]);
        // Also create `stable` on remote pointing to the same commit so wrong-branch targeting is testable.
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
        git_run(
            &runner,
            &local_dir,
            [
                "config",
                "remote.origin.fetch",
                "+refs/heads/release:refs/remotes/origin/stable",
            ],
        );
        git_run(&runner, &local_dir, ["fetch", "origin"]);
        git_run(&runner, &local_dir, ["branch", "local-work", &main_tip]);

        // Deleting tracking ref `origin/stable` must target `refs/heads/release`, NOT `refs/heads/stable`.
        let deleted =
            delete_remote_branch(&runner, &local_dir, "origin", "stable", &release_tip, 1)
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
        git_run(
            &runner,
            &local_dir,
            ["update-ref", "refs/remotes/origin/stable", &release_tip],
        );
        let unsafe_err = inspect_remote_branch_delete(&runner, &local_dir, "origin", "stable")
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

        // Add another branch on bare_dir that local_dir has NOT fetched yet, to prove
        // a failed remote delete does NOT run a fetch.
        git_run(&runner, &seed_dir, ["switch", "-c", "feat/unfetched"]);
        commit_file(&runner, &seed_dir, "u.txt", "1\n", "unfetched");
        git_run(&runner, &seed_dir, ["push", "origin", "feat/unfetched"]);

        // Install and pin a pre-receive hook on the bare remote refusing deletions.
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

        let err = delete_remote_branch(&runner, &local_dir, "origin", "feat/protected", &tip, 1)
            .expect_err("hook refusal must return CommandError");
        assert_eq!(err.failure_class, FailureClass::Other);
        assert!(
            err.output.contains("deletion refused by remote policy"),
            "expected hook output, got: {}",
            err.output
        );
        let cmd = err.command.as_deref().expect("command string");
        assert!(
            cmd.contains("git push --delete --no-follow-tags")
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
