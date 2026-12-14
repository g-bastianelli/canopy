use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass};
use crate::git::history::is_valid_commit_oid;
use crate::git::operations::{OperationActionResult, classify_started_operation};
use crate::git::runner::{GitRunMode, ProcessOutput, ProcessRunner};
use crate::git::status::{
    RepositoryOperation, detect_repository_operation_in_git_dir, resolve_git_dir,
};

const LOCAL_BRANCH_PREFIX: &str = "refs/heads/";
const REMOTE_BRANCH_PREFIX: &str = "refs/remotes/";

/// What a plain rebase of the current branch would replay, read before it
/// starts so the UI can warn first (AC-056, AC-091, AC-061).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RebasePlan {
    pub branch: String,
    pub onto: String,
    pub onto_ref: String,
    pub head_oid: String,
    pub onto_oid: String,
    pub replayed_commit_count: u32,
    pub merge_commit_count: u32,
    pub upstream: Option<String>,
    pub upstream_commit_count: u32,
}

struct CurrentBranch {
    ref_name: String,
    name: String,
    head_oid: String,
}

struct BranchTarget {
    ref_name: String,
    short_name: String,
    oid: String,
    argument: String,
}

fn git_failure(output: ProcessOutput) -> CommandError {
    CommandError::from_git_failure(
        output.command,
        output.exit_code,
        &output.stdout,
        &output.stderr,
        FailureClass::Other,
    )
}

fn trimmed_stdout(output: &ProcessOutput) -> String {
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn resolve_commit(
    runner: &ProcessRunner,
    repo_path: &Path,
    rev: &str,
) -> Result<Option<String>, CommandError> {
    let spec = format!("{rev}^{{commit}}");
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        [
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &spec,
        ],
    )?;
    if output.success {
        let oid = trimmed_stdout(&output);
        return Ok((!oid.is_empty()).then_some(oid));
    }
    // Exit 1 or 128: the revision (or the upstream) does not name a commit.
    if matches!(output.exit_code, Some(1 | 128)) {
        return Ok(None);
    }
    Err(git_failure(output))
}

fn ensure_no_operation_in_progress(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<(), CommandError> {
    let git_dir = resolve_git_dir(runner, repo_path)?;
    let label = match detect_repository_operation_in_git_dir(&git_dir) {
        RepositoryOperation::None => return Ok(()),
        RepositoryOperation::Merge => "merge",
        RepositoryOperation::Rebase => "rebase",
        RepositoryOperation::CherryPick => "cherry-pick",
    };
    Err(CommandError::internal(format!(
        "A {label} is already in progress. Continue or abort it first."
    )))
}

fn read_current_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    action: &str,
) -> Result<CurrentBranch, CommandError> {
    let symref = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["symbolic-ref", "--quiet", "HEAD"],
    )?;
    if !symref.success {
        if symref.exit_code == Some(1) {
            return Err(CommandError::internal(format!(
                "Cannot {action} while HEAD is detached. Check out a branch first."
            )));
        }
        return Err(git_failure(symref));
    }
    let ref_name = trimmed_stdout(&symref);
    let name = ref_name
        .strip_prefix(LOCAL_BRANCH_PREFIX)
        .unwrap_or(&ref_name)
        .to_owned();
    let Some(head_oid) = resolve_commit(runner, repo_path, "HEAD")? else {
        return Err(CommandError::internal(format!(
            "Cannot {action} because {name} has no commits yet."
        )));
    };
    Ok(CurrentBranch {
        ref_name,
        name,
        head_oid,
    })
}

fn is_ancestor(
    runner: &ProcessRunner,
    repo_path: &Path,
    ancestor: &str,
    descendant: &str,
) -> Result<bool, CommandError> {
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["merge-base", "--is-ancestor", ancestor, descendant],
    )?;
    if output.success {
        return Ok(true);
    }
    if output.exit_code == Some(1) {
        return Ok(false);
    }
    Err(git_failure(output))
}

fn resolve_branch_target(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_ref: &str,
) -> Result<BranchTarget, CommandError> {
    let short_name = branch_ref
        .strip_prefix(LOCAL_BRANCH_PREFIX)
        .or_else(|| branch_ref.strip_prefix(REMOTE_BRANCH_PREFIX))
        .filter(|name| !name.is_empty() && !branch_ref.contains('\0'));
    let Some(short_name) = short_name else {
        return Err(CommandError::internal(format!(
            "`{branch_ref}` is not a local or remote-tracking branch."
        )));
    };
    let Some(oid) = resolve_commit(runner, repo_path, branch_ref)? else {
        return Err(CommandError::internal(format!(
            "Branch {short_name} no longer exists. Reload and try again."
        )));
    };
    // Git names the branch as typed in merge messages and the reflog; the full
    // ref is used whenever the short name is ambiguous or resolves elsewhere.
    let symbolic = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        [
            "rev-parse",
            "--symbolic-full-name",
            "--verify",
            "--quiet",
            "--end-of-options",
            short_name,
        ],
    )?;
    let argument = if symbolic.success
        && symbolic.stderr.is_empty()
        && trimmed_stdout(&symbolic) == branch_ref
    {
        short_name.to_owned()
    } else {
        branch_ref.to_owned()
    };
    Ok(BranchTarget {
        ref_name: branch_ref.to_owned(),
        short_name: short_name.to_owned(),
        oid,
        argument,
    })
}

fn ensure_target_unchanged(target: &BranchTarget, expected_oid: &str) -> Result<(), CommandError> {
    if target.oid == expected_oid {
        return Ok(());
    }
    Err(CommandError::internal(format!(
        "{} moved since it was shown. Reload and try again.",
        target.short_name
    )))
}

fn count_commits(
    runner: &ProcessRunner,
    repo_path: &Path,
    revisions: &[&str],
) -> Result<u32, CommandError> {
    let mut args = vec!["rev-list", "--count"];
    args.extend_from_slice(revisions);
    args.push("--");
    let output = runner.run_git(repo_path, GitRunMode::Read, args)?;
    trimmed_stdout(&output).parse::<u32>().map_err(|error| {
        CommandError::internal(format!("Unexpected `git rev-list --count` output: {error}"))
    })
}

fn read_upstream(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Option<(String, String)>, CommandError> {
    let Some(oid) = resolve_commit(runner, repo_path, "@{upstream}")? else {
        return Ok(None);
    };
    let name = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--abbrev-ref", "@{upstream}"],
    )?;
    Ok(Some((trimmed_stdout(&name), oid)))
}

/// Counts the commits of `onto..head` that the upstream already contains:
/// those are the ancestors of the merge bases of `head` and the upstream that
/// `onto` does not contain.
fn count_replayed_commits_on_upstream(
    runner: &ProcessRunner,
    repo_path: &Path,
    head_oid: &str,
    upstream_oid: &str,
    onto_oid: &str,
) -> Result<u32, CommandError> {
    let bases = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["merge-base", "--all", head_oid, upstream_oid],
    )?;
    if !bases.success {
        // Exit 1: no common history with the upstream.
        if bases.exit_code == Some(1) {
            return Ok(0);
        }
        return Err(git_failure(bases));
    }
    let stdout = trimmed_stdout(&bases);
    let excluded_onto = format!("^{onto_oid}");
    let mut revisions: Vec<&str> = stdout.split_whitespace().collect();
    if revisions.is_empty() {
        return Ok(0);
    }
    revisions.push(&excluded_onto);
    count_commits(runner, repo_path, &revisions)
}

/// Merges a local or remote-tracking branch into the current branch with
/// `git merge --no-edit`, so no editor opens (AC-055). A stop on conflicts is
/// returned as an outcome for the operation banner.
pub(crate) fn merge_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_ref: &str,
    expected_oid: &str,
) -> Result<OperationActionResult, CommandError> {
    ensure_no_operation_in_progress(runner, repo_path)?;
    let current = read_current_branch(runner, repo_path, "merge")?;
    let target = resolve_branch_target(runner, repo_path, branch_ref)?;
    if target.ref_name == current.ref_name {
        return Err(CommandError::internal(format!(
            "Cannot merge {} into itself.",
            current.name
        )));
    }
    ensure_target_unchanged(&target, expected_oid)?;
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Mutation,
        ["merge", "--no-edit", "--end-of-options", &target.argument],
    )?;
    classify_started_operation(runner, repo_path, RepositoryOperation::Merge, output)
}

/// Reads what rebasing the current branch onto `onto_ref` would replay: the
/// merge commits a plain rebase drops (AC-091) and the commits already on the
/// branch's upstream (AC-061).
pub(crate) fn inspect_rebase(
    runner: &ProcessRunner,
    repo_path: &Path,
    onto_ref: &str,
) -> Result<RebasePlan, CommandError> {
    ensure_no_operation_in_progress(runner, repo_path)?;
    let current = read_current_branch(runner, repo_path, "rebase")?;
    let onto = resolve_branch_target(runner, repo_path, onto_ref)?;
    if onto.ref_name == current.ref_name {
        return Err(CommandError::internal(format!(
            "Cannot rebase {} onto itself.",
            current.name
        )));
    }
    let range = format!("{}..{}", onto.oid, current.head_oid);
    let merge_commit_count = count_commits(runner, repo_path, &["--min-parents=2", &range])?;
    // A linear branch whose base already includes `onto` is a no-op in plain
    // `git rebase`, so nothing is replayed or rewritten on its upstream.
    let already_linearly_on_onto =
        merge_commit_count == 0 && is_ancestor(runner, repo_path, &onto.oid, &current.head_oid)?;
    let replayed_commit_count = if already_linearly_on_onto {
        0
    } else {
        count_commits(runner, repo_path, &["--no-merges", &range])?
    };
    let (upstream, upstream_commit_count) = match read_upstream(runner, repo_path)? {
        None => (None, 0),
        Some((name, upstream_oid)) => {
            let count = if already_linearly_on_onto {
                0
            } else {
                count_replayed_commits_on_upstream(
                    runner,
                    repo_path,
                    &current.head_oid,
                    &upstream_oid,
                    &onto.oid,
                )?
            };
            (Some(name), count)
        }
    };
    Ok(RebasePlan {
        branch: current.name,
        onto: onto.short_name,
        onto_ref: onto.ref_name,
        head_oid: current.head_oid,
        onto_oid: onto.oid,
        replayed_commit_count,
        merge_commit_count,
        upstream,
        upstream_commit_count,
    })
}

/// Rebases the current branch onto `onto_ref` with a plain `git rebase`,
/// refusing when either side moved or newly pushed commits appeared since the
/// plan was read (AC-056, AC-061).
pub(crate) fn rebase_current_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    onto_ref: &str,
    expected_head_oid: &str,
    expected_onto_oid: &str,
    expected_upstream_commit_count: u32,
) -> Result<OperationActionResult, CommandError> {
    ensure_no_operation_in_progress(runner, repo_path)?;
    let current = read_current_branch(runner, repo_path, "rebase")?;
    if current.head_oid != expected_head_oid {
        return Err(CommandError::internal(format!(
            "{} moved since the rebase was reviewed. Reload and try again.",
            current.name
        )));
    }
    let onto = resolve_branch_target(runner, repo_path, onto_ref)?;
    if onto.ref_name == current.ref_name {
        return Err(CommandError::internal(format!(
            "Cannot rebase {} onto itself.",
            current.name
        )));
    }
    ensure_target_unchanged(&onto, expected_onto_oid)?;
    let range = format!("{}..{}", onto.oid, current.head_oid);
    let merge_commit_count = count_commits(runner, repo_path, &["--min-parents=2", &range])?;
    let already_linearly_on_onto =
        merge_commit_count == 0 && is_ancestor(runner, repo_path, &onto.oid, &current.head_oid)?;
    if !already_linearly_on_onto
        && let Some((upstream_name, upstream_oid)) = read_upstream(runner, repo_path)?
    {
        let live_upstream_count = count_replayed_commits_on_upstream(
            runner,
            repo_path,
            &current.head_oid,
            &upstream_oid,
            &onto.oid,
        )?;
        if live_upstream_count > expected_upstream_commit_count {
            return Err(CommandError::internal(format!(
                "Commits on {upstream_name} changed since the rebase was reviewed. Try again."
            )));
        }
    }
    // Canopy's rebase is the plain one its warning describes, whatever
    // `rebase.rebaseMerges` says (spec non-goal: `--rebase-merges`).
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Mutation,
        [
            "rebase",
            "--no-rebase-merges",
            "--end-of-options",
            &onto.argument,
        ],
    )?;
    classify_started_operation(runner, repo_path, RepositoryOperation::Rebase, output)
}

/// Applies one non-merge commit that is not on the current branch on top of
/// it (AC-057). A merge commit is refused because it needs a mainline parent
/// (D19, AC-077).
pub(crate) fn cherry_pick_commit(
    runner: &ProcessRunner,
    repo_path: &Path,
    commit: &str,
) -> Result<OperationActionResult, CommandError> {
    if !is_valid_commit_oid(commit) {
        return Err(CommandError::internal(format!(
            "`{commit}` is not a full commit hash."
        )));
    }
    ensure_no_operation_in_progress(runner, repo_path)?;
    let Some(head_oid) = resolve_commit(runner, repo_path, "HEAD")? else {
        return Err(CommandError::internal(
            "Cannot cherry-pick before the current branch has a commit.",
        ));
    };
    let Some(oid) = resolve_commit(runner, repo_path, commit)? else {
        return Err(CommandError::internal(format!(
            "Commit {commit} is not in this repository."
        )));
    };
    let short = oid.get(..7).unwrap_or(&oid);
    let parents = runner.run_git(
        repo_path,
        GitRunMode::Read,
        [
            "rev-list",
            "--parents",
            "-n",
            "1",
            "--end-of-options",
            &oid,
            "--",
        ],
    )?;
    if trimmed_stdout(&parents).split_whitespace().count() > 2 {
        return Err(CommandError::internal(format!(
            "Cannot cherry-pick {short} because it is a merge commit: picking a merge needs a choice of mainline parent, which Canopy does not offer."
        )));
    }
    if is_ancestor(runner, repo_path, &oid, &head_oid)? {
        return Err(CommandError::internal(format!(
            "Commit {short} is already on the current branch."
        )));
    }
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Mutation,
        ["cherry-pick", "--end-of-options", &oid],
    )?;
    classify_started_operation(runner, repo_path, RepositoryOperation::CherryPick, output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::operations::OperationActionOutcome;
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

    fn git<I, S>(runner: &ProcessRunner, dir: &Path, args: I) -> String
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let output = runner
            .run_git(dir, GitRunMode::Mutation, args)
            .expect("git command succeeds");
        trimmed_stdout(&output)
    }

    fn init_repo(runner: &ProcessRunner, dir: &Path) {
        fs::create_dir_all(dir).expect("create repo dir");
        git(runner, dir, ["init", "-b", "main"]);
        git(runner, dir, ["config", "core.hooksPath", "/dev/null"]);
        git(runner, dir, ["config", "commit.gpgsign", "false"]);
        git(runner, dir, ["config", "user.name", "Canopy Test"]);
        git(runner, dir, ["config", "user.email", "test@example.com"]);
        // An editor that fails proves that no command opens one.
        git(runner, dir, ["config", "core.editor", "false"]);
    }

    fn commit_file(runner: &ProcessRunner, dir: &Path, file: &str, content: &str) -> String {
        fs::write(dir.join(file), content).expect("write file");
        git(runner, dir, ["add", file]);
        git(runner, dir, ["commit", "-m", &format!("edit {file}")]);
        git(runner, dir, ["rev-parse", "HEAD"])
    }

    fn rev(runner: &ProcessRunner, dir: &Path, spec: &str) -> String {
        git(runner, dir, ["rev-parse", spec])
    }

    /// `main` and `topic` diverge from a common base with disjoint files.
    fn diverged_repo(runner: &ProcessRunner, temp: &TempDir) -> std::path::PathBuf {
        let dir = temp.path().join("repo");
        init_repo(runner, &dir);
        commit_file(runner, &dir, "base.txt", "base\n");
        git(runner, &dir, ["switch", "-c", "topic"]);
        commit_file(runner, &dir, "topic.txt", "topic\n");
        git(runner, &dir, ["switch", "main"]);
        commit_file(runner, &dir, "main.txt", "main\n");
        dir
    }

    #[test]
    fn merge_creates_merge_commit_without_editor() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        let main_tip = rev(&runner, &dir, "main");
        let topic_tip = rev(&runner, &dir, "topic");

        let result = merge_branch(&runner, &dir, "refs/heads/topic", &topic_tip).expect("merge");

        assert_eq!(result.outcome, OperationActionOutcome::Completed);
        assert_eq!(rev(&runner, &dir, "HEAD^1"), main_tip);
        assert_eq!(rev(&runner, &dir, "HEAD^2"), topic_tip);
        assert_eq!(
            git(&runner, &dir, ["log", "-1", "--format=%s"]),
            "Merge branch 'topic'"
        );
    }

    #[test]
    fn merge_fast_forwards_when_possible() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = temp.path().join("repo");
        init_repo(&runner, &dir);
        commit_file(&runner, &dir, "base.txt", "base\n");
        git(&runner, &dir, ["switch", "-c", "topic"]);
        let topic_tip = commit_file(&runner, &dir, "topic.txt", "topic\n");
        git(&runner, &dir, ["switch", "main"]);

        let result = merge_branch(&runner, &dir, "refs/heads/topic", &topic_tip).expect("merge");

        assert_eq!(result.outcome, OperationActionOutcome::Completed);
        assert_eq!(rev(&runner, &dir, "HEAD"), topic_tip);
    }

    #[test]
    fn merge_stopping_on_conflicts_reports_the_stop() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = temp.path().join("repo");
        init_repo(&runner, &dir);
        commit_file(&runner, &dir, "shared.txt", "base\n");
        git(&runner, &dir, ["switch", "-c", "topic"]);
        let topic_tip = commit_file(&runner, &dir, "shared.txt", "topic\n");
        git(&runner, &dir, ["switch", "main"]);
        commit_file(&runner, &dir, "shared.txt", "main\n");

        let result = merge_branch(&runner, &dir, "refs/heads/topic", &topic_tip).expect("merge");

        assert_eq!(
            result.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Merge,
                conflict_count: 1,
            }
        );
    }

    #[test]
    fn merge_refuses_a_branch_that_moved() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        let main_tip = rev(&runner, &dir, "main");

        let error = merge_branch(&runner, &dir, "refs/heads/topic", &main_tip)
            .expect_err("stale target is refused");

        assert!(error.message.contains("moved"));
        assert_eq!(rev(&runner, &dir, "HEAD"), main_tip);
    }

    #[test]
    fn rebase_replays_the_current_branch_onto_another() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        git(&runner, &dir, ["switch", "topic"]);
        let main_tip = rev(&runner, &dir, "main");

        let plan = inspect_rebase(&runner, &dir, "refs/heads/main").expect("plan");
        assert_eq!(plan.branch, "topic");
        assert_eq!(plan.onto, "main");
        assert_eq!(plan.replayed_commit_count, 1);
        assert_eq!(plan.merge_commit_count, 0);
        assert_eq!(plan.upstream, None);

        let result = rebase_current_branch(
            &runner,
            &dir,
            "refs/heads/main",
            &plan.head_oid,
            &plan.onto_oid,
            plan.upstream_commit_count,
        )
        .expect("rebase");

        assert_eq!(result.outcome, OperationActionOutcome::Completed);
        assert_eq!(rev(&runner, &dir, "HEAD^"), main_tip);
        assert_eq!(
            git(&runner, &dir, ["symbolic-ref", "--short", "HEAD"]),
            "topic"
        );
    }

    #[test]
    fn rebase_refuses_when_the_branch_moved_after_inspection() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        git(&runner, &dir, ["switch", "topic"]);
        let plan = inspect_rebase(&runner, &dir, "refs/heads/main").expect("plan");
        let moved_tip = commit_file(&runner, &dir, "later.txt", "later\n");

        let error = rebase_current_branch(
            &runner,
            &dir,
            "refs/heads/main",
            &plan.head_oid,
            &plan.onto_oid,
            plan.upstream_commit_count,
        )
        .expect_err("stale plan is refused");

        assert!(error.message.contains("moved"));
        assert_eq!(rev(&runner, &dir, "HEAD"), moved_tip);
    }

    #[test]
    fn inspect_rebase_detects_merge_commits_in_the_replayed_range() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        git(&runner, &dir, ["switch", "-c", "feature", "topic"]);
        git(&runner, &dir, ["switch", "-c", "side", "topic"]);
        commit_file(&runner, &dir, "side.txt", "side\n");
        git(&runner, &dir, ["switch", "feature"]);
        commit_file(&runner, &dir, "feature.txt", "feature\n");
        git(&runner, &dir, ["merge", "--no-edit", "side"]);

        let plan = inspect_rebase(&runner, &dir, "refs/heads/main").expect("plan");

        assert_eq!(plan.merge_commit_count, 1);
        assert_eq!(plan.replayed_commit_count, 3);
    }

    #[test]
    fn inspect_rebase_counts_commits_already_on_the_upstream() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        git(&runner, &dir, ["switch", "topic"]);
        git(
            &runner,
            &dir,
            ["config", "remote.origin.url", "/nonexistent/origin.git"],
        );
        git(
            &runner,
            &dir,
            [
                "config",
                "remote.origin.fetch",
                "+refs/heads/*:refs/remotes/origin/*",
            ],
        );
        git(
            &runner,
            &dir,
            ["update-ref", "refs/remotes/origin/topic", "topic"],
        );
        git(&runner, &dir, ["branch", "--set-upstream-to=origin/topic"]);
        commit_file(&runner, &dir, "local.txt", "local\n");

        let pushed = inspect_rebase(&runner, &dir, "refs/heads/main").expect("plan");
        assert_eq!(pushed.upstream.as_deref(), Some("origin/topic"));
        assert_eq!(pushed.replayed_commit_count, 2);
        assert_eq!(pushed.upstream_commit_count, 1);

        // Rebasing onto the upstream itself is a no-op when linearly ahead,
        // and even after divergence rewrites only the unpushed local commit.
        let onto_upstream =
            inspect_rebase(&runner, &dir, "refs/remotes/origin/topic").expect("plan");
        assert_eq!(onto_upstream.replayed_commit_count, 0);
        assert_eq!(onto_upstream.upstream_commit_count, 0);

        git(
            &runner,
            &dir,
            ["switch", "-c", "remote-tip", "origin/topic"],
        );
        let remote_tip = commit_file(&runner, &dir, "remote.txt", "remote\n");
        git(
            &runner,
            &dir,
            ["update-ref", "refs/remotes/origin/topic", &remote_tip],
        );
        git(&runner, &dir, ["switch", "topic"]);

        let onto_diverged_upstream =
            inspect_rebase(&runner, &dir, "refs/remotes/origin/topic").expect("plan");
        assert_eq!(onto_diverged_upstream.replayed_commit_count, 1);
        assert_eq!(onto_diverged_upstream.upstream_commit_count, 0);
    }

    #[test]
    fn cherry_pick_applies_a_commit_on_top_of_the_current_branch() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        let main_tip = rev(&runner, &dir, "main");
        let topic_tip = rev(&runner, &dir, "topic");

        let result = cherry_pick_commit(&runner, &dir, &topic_tip).expect("cherry-pick");

        assert_eq!(result.outcome, OperationActionOutcome::Completed);
        assert_eq!(rev(&runner, &dir, "HEAD^"), main_tip);
        assert_eq!(
            fs::read_to_string(dir.join("topic.txt")).expect("picked file"),
            "topic\n"
        );
    }

    #[test]
    fn cherry_pick_refuses_a_merge_commit_with_the_reason() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        git(&runner, &dir, ["switch", "-c", "merged", "main"]);
        git(&runner, &dir, ["merge", "--no-edit", "topic"]);
        let merge_commit = rev(&runner, &dir, "HEAD");
        git(&runner, &dir, ["switch", "topic"]);
        let topic_tip = rev(&runner, &dir, "HEAD");

        let error =
            cherry_pick_commit(&runner, &dir, &merge_commit).expect_err("merge commit is refused");

        assert!(error.message.contains("merge commit"));
        assert!(error.message.contains("mainline"));
        assert_eq!(rev(&runner, &dir, "HEAD"), topic_tip);
    }

    #[test]
    fn cherry_pick_refuses_a_commit_already_on_the_branch() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        let base = rev(&runner, &dir, "main^");

        let error = cherry_pick_commit(&runner, &dir, &base).expect_err("ancestor is refused");

        assert!(error.message.contains("already on the current branch"));
    }

    #[test]
    fn inspect_rebase_skips_warning_when_linear_branch_is_already_on_onto() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = temp.path().join("repo");
        init_repo(&runner, &dir);
        commit_file(&runner, &dir, "base.txt", "base\n");
        git(&runner, &dir, ["switch", "-c", "topic"]);
        commit_file(&runner, &dir, "topic.txt", "topic\n");
        git(
            &runner,
            &dir,
            ["config", "remote.origin.url", "/nonexistent/origin.git"],
        );
        git(
            &runner,
            &dir,
            [
                "config",
                "remote.origin.fetch",
                "+refs/heads/*:refs/remotes/origin/*",
            ],
        );
        git(
            &runner,
            &dir,
            ["update-ref", "refs/remotes/origin/topic", "topic"],
        );
        git(&runner, &dir, ["branch", "--set-upstream-to=origin/topic"]);

        let plan = inspect_rebase(&runner, &dir, "refs/heads/main").expect("plan");
        assert_eq!(plan.replayed_commit_count, 0);
        assert_eq!(plan.merge_commit_count, 0);
        assert_eq!(plan.upstream_commit_count, 0);
    }

    #[test]
    fn rebase_refuses_when_commits_were_pushed_after_inspection() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        git(&runner, &dir, ["switch", "topic"]);
        let plan = inspect_rebase(&runner, &dir, "refs/heads/main").expect("plan");
        assert_eq!(plan.upstream_commit_count, 0);

        git(
            &runner,
            &dir,
            ["config", "remote.origin.url", "/nonexistent/origin.git"],
        );
        git(
            &runner,
            &dir,
            [
                "config",
                "remote.origin.fetch",
                "+refs/heads/*:refs/remotes/origin/*",
            ],
        );
        git(
            &runner,
            &dir,
            ["update-ref", "refs/remotes/origin/topic", "topic"],
        );
        git(&runner, &dir, ["branch", "--set-upstream-to=origin/topic"]);

        let error = rebase_current_branch(
            &runner,
            &dir,
            "refs/heads/main",
            &plan.head_oid,
            &plan.onto_oid,
            plan.upstream_commit_count,
        )
        .expect_err("newly pushed commits require re-confirmation");
        assert!(error.message.contains("origin/topic"));
    }

    #[test]
    fn merge_handles_ambiguous_branch_and_tag_name() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        let topic_tip = rev(&runner, &dir, "topic");
        git(&runner, &dir, ["tag", "topic", "main"]);

        let result = merge_branch(&runner, &dir, "refs/heads/topic", &topic_tip)
            .expect("merge unambiguous full ref");
        assert_eq!(result.outcome, OperationActionOutcome::Completed);
        assert_eq!(rev(&runner, &dir, "HEAD^2"), topic_tip);
    }

    fn conflicting_repo(
        runner: &ProcessRunner,
        temp: &TempDir,
    ) -> (std::path::PathBuf, String, String) {
        let dir = temp.path().join("repo");
        init_repo(runner, &dir);
        commit_file(runner, &dir, "shared.txt", "base\n");
        git(runner, &dir, ["switch", "-c", "topic"]);
        let topic_tip = commit_file(runner, &dir, "shared.txt", "topic\n");
        git(runner, &dir, ["switch", "main"]);
        let main_tip = commit_file(runner, &dir, "shared.txt", "main\n");
        (dir, main_tip, topic_tip)
    }

    #[test]
    fn conflicting_merge_resolves_and_continues() {
        use crate::git::conflicts::{
            ConflictResolution, read_conflict_file, resolve_conflict_file,
        };
        use crate::git::operations::continue_operation;

        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let (dir, main_tip, topic_tip) = conflicting_repo(&runner, &temp);

        let merged = merge_branch(&runner, &dir, "refs/heads/topic", &topic_tip).expect("merge");
        assert_eq!(
            merged.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Merge,
                conflict_count: 1,
            }
        );
        let conflict = read_conflict_file(&runner, &dir, b"shared.txt").expect("read conflict");
        assert_eq!(conflict.labels.current_label, "Current (main)");
        assert_eq!(conflict.labels.incoming_label, "Incoming (topic)");
        resolve_conflict_file(
            &runner,
            &dir,
            b"shared.txt",
            &conflict.version,
            &ConflictResolution::Text {
                content: "merged\n".to_owned(),
            },
        )
        .expect("resolve merge conflict");
        let continued = continue_operation(&runner, &dir, Some(RepositoryOperation::Merge), None)
            .expect("continue merge");
        assert_eq!(continued.outcome, OperationActionOutcome::Completed);
        assert_eq!(rev(&runner, &dir, "HEAD^1"), main_tip);
        assert_eq!(rev(&runner, &dir, "HEAD^2"), topic_tip);
    }

    #[test]
    fn conflicting_rebase_and_cherry_pick_resolve_and_continue() {
        use crate::git::conflicts::{
            ConflictResolution, read_conflict_file, resolve_conflict_file,
        };
        use crate::git::operations::continue_operation;

        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let (dir, main_tip, topic_tip) = conflicting_repo(&runner, &temp);

        // Rebase topic onto main -> conflicts -> resolve -> continue.
        git(&runner, &dir, ["switch", "topic"]);
        let plan = inspect_rebase(&runner, &dir, "refs/heads/main").expect("plan");
        let rebased = rebase_current_branch(
            &runner,
            &dir,
            "refs/heads/main",
            &plan.head_oid,
            &plan.onto_oid,
            plan.upstream_commit_count,
        )
        .expect("rebase");
        assert_eq!(
            rebased.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Rebase,
                conflict_count: 1,
            }
        );
        let rebase_conflict =
            read_conflict_file(&runner, &dir, b"shared.txt").expect("read rebase conflict");
        assert_eq!(rebase_conflict.labels.current_label, "Current (main)");
        resolve_conflict_file(
            &runner,
            &dir,
            b"shared.txt",
            &rebase_conflict.version,
            &ConflictResolution::Text {
                content: "rebased\n".to_owned(),
            },
        )
        .expect("resolve rebase conflict");
        let continued_rebase =
            continue_operation(&runner, &dir, Some(RepositoryOperation::Rebase), None)
                .expect("continue rebase");
        assert_eq!(continued_rebase.outcome, OperationActionOutcome::Completed);
        assert_eq!(rev(&runner, &dir, "HEAD^"), main_tip);

        // Cherry-pick old topic_tip onto main -> conflicts -> resolve -> continue.
        git(&runner, &dir, ["switch", "main"]);
        let picked = cherry_pick_commit(&runner, &dir, &topic_tip).expect("cherry-pick");
        assert_eq!(
            picked.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::CherryPick,
                conflict_count: 1,
            }
        );
        let pick_conflict =
            read_conflict_file(&runner, &dir, b"shared.txt").expect("read cherry-pick conflict");
        assert_eq!(pick_conflict.labels.current_label, "Current (main)");
        resolve_conflict_file(
            &runner,
            &dir,
            b"shared.txt",
            &pick_conflict.version,
            &ConflictResolution::Text {
                content: "picked\n".to_owned(),
            },
        )
        .expect("resolve cherry-pick conflict");
        let continued_pick =
            continue_operation(&runner, &dir, Some(RepositoryOperation::CherryPick), None)
                .expect("continue cherry-pick");
        assert_eq!(continued_pick.outcome, OperationActionOutcome::Completed);
        assert_eq!(rev(&runner, &dir, "HEAD^"), main_tip);
        assert_eq!(
            fs::read_to_string(dir.join("shared.txt")).expect("read picked"),
            "picked\n"
        );
    }
}
