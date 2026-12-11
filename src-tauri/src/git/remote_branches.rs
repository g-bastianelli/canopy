use std::collections::HashSet;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::branches::count_commits_only_reachable_from_ref;
use crate::git::error::{CommandError, FailureClass};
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

/// Inspects a remote branch before confirming deletion: refuses the remote's
/// default branch (AC-106) and counts commits reachable only from this
/// remote-tracking ref (AC-104).
pub(crate) fn inspect_remote_branch_delete(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &str,
    branch: &str,
) -> Result<RemoteBranchDeletePlan, CommandError> {
    ensure_valid_remote_and_branch(remote, branch)?;
    let full_ref = format!("refs/remotes/{remote}/{branch}");

    for _ in 0..3 {
        if let Some(default_branch) = read_remote_default_branch(runner, repo_path, remote)?
            && default_branch == branch
        {
            return Ok(RemoteBranchDeletePlan::RefusedDefaultBranch {
                remote: remote.to_owned(),
                branch: branch.to_owned(),
            });
        }

        let tip_hash = read_remote_branch_tip_hash(runner, repo_path, remote, branch)?;
        let unreachable_commit_count =
            count_commits_only_reachable_from_ref(runner, repo_path, &full_ref)?;
        let verified_tip = read_remote_branch_tip_hash(runner, repo_path, remote, branch)?;
        if verified_tip == tip_hash {
            return Ok(RemoteBranchDeletePlan::Confirm {
                remote: remote.to_owned(),
                branch: branch.to_owned(),
                tip_hash,
                unreachable_commit_count,
            });
        }
    }

    Err(CommandError::internal(format!(
        "Remote branch '{remote}/{branch}' changed while inspecting deletion impact; please try again."
    )))
}

/// Deletes `branch` on `remote` using `git push --delete -- <remote> refs/heads/<branch>`
/// after verifying default-branch refusal and confirming tip/count stability
/// (AC-105, AC-106, AC-093).
pub(crate) fn delete_remote_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &str,
    branch: &str,
    expected_tip_hash: &str,
    expected_unreachable_commit_count: u32,
) -> Result<DeleteRemoteBranchResult, CommandError> {
    let plan = inspect_remote_branch_delete(runner, repo_path, remote, branch)?;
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

    let remote_branch_ref = format!("refs/heads/{branch}");
    runner.run_git(
        repo_path,
        GitRunMode::Mutation,
        ["push", "--delete", "--", &remote, &remote_branch_ref],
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

        // Create and push feat/shared with one extra commit on origin.
        git_run(&runner, &seed_dir, ["switch", "-c", "feat/shared"]);
        let shared_tip = commit_file(&runner, &seed_dir, "shared.txt", "2\n", "shared commit");
        git_run(&runner, &seed_dir, ["push", "-u", "origin", "feat/shared"]);

        // Clone into local_dir and check out feat/shared locally too.
        clone_from_bare(&runner, &bare_dir, &local_dir);
        git_run(
            &runner,
            &local_dir,
            ["switch", "--track", "origin/feat/shared"],
        );
        git_run(&runner, &local_dir, ["switch", "main"]);

        // Shared commit is reachable from local `feat/shared`, so unique count is 0.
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
        // Create a tag with the exact same name `release-1` pointing to base_tip.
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

        // Cloned repository has `refs/remotes/origin/HEAD` pointing to `refs/remotes/origin/main`.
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

        // Without `refs/remotes/origin/HEAD` (e.g., manual remote without remote HEAD),
        // default-branch detection returns None and deletion is not refused as default.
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
    fn returns_confirmation_changed_when_remote_tracking_ref_moves() {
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

        // Install a pre-receive hook on the bare remote refusing deletions.
        let hooks_dir = bare_dir.join("hooks");
        fs::create_dir_all(&hooks_dir).expect("create hooks dir");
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
        assert_eq!(
            err.command.as_deref(),
            Some("git push --delete -- origin refs/heads/feat/protected")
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
