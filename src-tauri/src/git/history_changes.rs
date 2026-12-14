use std::collections::BTreeSet;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass};
use crate::git::history::is_valid_commit_oid;
use crate::git::operations::{OperationActionResult, classify_started_operation};
use crate::git::runner::{GitRunMode, ProcessOutput, ProcessRunner};
use crate::git::stashes::find_ignored_path_collision;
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
    pub branch_ref: String,
    pub onto: String,
    pub onto_ref: String,
    pub head_oid: String,
    pub onto_oid: String,
    pub replayed_commit_count: u32,
    pub merge_commit_count: u32,
    pub skipped_commit_count: u32,
    pub upstream: Option<String>,
    pub upstream_commit_count: u32,
}

/// Validated branch and target expectations for starting a merge.
pub(crate) struct MergeBranchArgs<'a> {
    pub(crate) branch_ref: &'a str,
    pub(crate) expected_oid: &'a str,
    pub(crate) expected_head_ref: &'a str,
    pub(crate) expected_head_oid: &'a str,
}

/// Validated branch and target expectations for inspecting a plain rebase.
pub(crate) struct InspectRebaseArgs<'a> {
    pub(crate) onto_ref: &'a str,
    pub(crate) expected_onto_oid: &'a str,
    pub(crate) expected_head_ref: &'a str,
    pub(crate) expected_head_oid: &'a str,
}

/// Validated expectations captured during inspection and checked again under
/// the mutation lock before starting a plain rebase.
pub(crate) struct RebaseBranchArgs<'a> {
    pub(crate) onto_ref: &'a str,
    pub(crate) expected_branch_ref: &'a str,
    pub(crate) expected_head_oid: &'a str,
    pub(crate) expected_onto_oid: &'a str,
    pub(crate) expected_upstream_commit_count: u32,
}

/// Validated checkout expectations for cherry-picking a commit.
pub(crate) struct CherryPickArgs<'a> {
    pub(crate) commit: &'a str,
    pub(crate) expected_head_ref: Option<&'a str>,
    pub(crate) expected_head_oid: &'a str,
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

fn read_symbolic_head(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Option<String>, CommandError> {
    let symref = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["symbolic-ref", "--quiet", "HEAD"],
    )?;
    if symref.success {
        let ref_name = trimmed_stdout(&symref);
        return Ok((!ref_name.is_empty()).then_some(ref_name));
    }
    if symref.exit_code == Some(1) {
        return Ok(None);
    }
    Err(git_failure(symref))
}

fn read_current_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    action: &str,
) -> Result<CurrentBranch, CommandError> {
    let Some(ref_name) = read_symbolic_head(runner, repo_path)? else {
        return Err(CommandError::internal(format!(
            "Cannot {action} while HEAD is detached. Check out a branch first."
        )));
    };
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

fn ensure_current_branch_matches(
    current: &CurrentBranch,
    expected_branch_ref: &str,
    expected_head_oid: &str,
    context: &str,
) -> Result<(), CommandError> {
    if current.ref_name != expected_branch_ref {
        let expected_name = expected_branch_ref
            .strip_prefix(LOCAL_BRANCH_PREFIX)
            .unwrap_or(expected_branch_ref);
        return Err(CommandError::internal(format!(
            "Current branch changed from {expected_name} to {} {context}. Reload and try again.",
            current.name
        )));
    }
    if current.head_oid != expected_head_oid {
        return Err(CommandError::internal(format!(
            "{} moved {context}. Reload and try again.",
            current.name
        )));
    }
    Ok(())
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

fn collect_nul_paths(stdout: &[u8], out: &mut BTreeSet<Vec<u8>>) {
    for path in stdout.split(|&byte| byte == b'\0') {
        if !path.is_empty() {
            out.insert(path.to_vec());
        }
    }
}

fn collect_diff_paths(
    runner: &ProcessRunner,
    repo_path: &Path,
    from_oid: &str,
    to_oid: &str,
    out: &mut BTreeSet<Vec<u8>>,
) -> Result<(), CommandError> {
    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["diff", "--name-only", "-z", from_oid, to_oid, "--"],
    )?;
    collect_nul_paths(&output.stdout, out);
    Ok(())
}

fn ensure_no_ignored_collision(
    runner: &ProcessRunner,
    repo_path: &Path,
    paths: &BTreeSet<Vec<u8>>,
    action: &str,
) -> Result<(), CommandError> {
    let target_paths: Vec<Vec<u8>> = paths.iter().cloned().collect();
    if let Some(colliding) = find_ignored_path_collision(runner, repo_path, &target_paths)? {
        return Err(CommandError::internal(format!(
            "Cannot {action} because ignored file `{colliding}` would be overwritten. Move or remove it first."
        )));
    }
    Ok(())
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
    args: &MergeBranchArgs<'_>,
) -> Result<OperationActionResult, CommandError> {
    ensure_no_operation_in_progress(runner, repo_path)?;
    let current = read_current_branch(runner, repo_path, "merge")?;
    ensure_current_branch_matches(
        &current,
        args.expected_head_ref,
        args.expected_head_oid,
        "since the menu was opened",
    )?;
    let target = resolve_branch_target(runner, repo_path, args.branch_ref)?;
    if target.ref_name == current.ref_name {
        return Err(CommandError::internal(format!(
            "Cannot merge {} into itself.",
            current.name
        )));
    }
    ensure_target_unchanged(&target, args.expected_oid)?;

    let mut touched_paths = BTreeSet::new();
    collect_diff_paths(
        runner,
        repo_path,
        &current.head_oid,
        &target.oid,
        &mut touched_paths,
    )?;
    ensure_no_ignored_collision(runner, repo_path, &touched_paths, "merge")?;

    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Mutation,
        ["merge", "--no-edit", "--end-of-options", &target.argument],
    )?;
    classify_started_operation(runner, repo_path, RepositoryOperation::Merge, output)
}

/// Reads what rebasing the current branch would replay: the merge commits a
/// plain rebase drops (AC-091), patch-equivalent commits Git will skip, and
/// the commits already on the branch's upstream (AC-061).
pub(crate) fn inspect_rebase(
    runner: &ProcessRunner,
    repo_path: &Path,
    args: &InspectRebaseArgs<'_>,
) -> Result<RebasePlan, CommandError> {
    ensure_no_operation_in_progress(runner, repo_path)?;
    let current = read_current_branch(runner, repo_path, "rebase")?;
    ensure_current_branch_matches(
        &current,
        args.expected_head_ref,
        args.expected_head_oid,
        "since the menu was opened",
    )?;
    let onto = resolve_branch_target(runner, repo_path, args.onto_ref)?;
    if onto.ref_name == current.ref_name {
        return Err(CommandError::internal(format!(
            "Cannot rebase {} onto itself.",
            current.name
        )));
    }
    ensure_target_unchanged(&onto, args.expected_onto_oid)?;

    let range = format!("{}..{}", onto.oid, current.head_oid);
    let merge_commit_count = count_commits(runner, repo_path, &["--min-parents=2", &range])?;
    // A linear branch whose base already includes `onto` is a no-op in plain
    // `git rebase`, so nothing is replayed, skipped, or rewritten on its upstream.
    let already_linearly_on_onto =
        merge_commit_count == 0 && is_ancestor(runner, repo_path, &onto.oid, &current.head_oid)?;
    let (replayed_commit_count, skipped_commit_count) = if already_linearly_on_onto {
        (0, 0)
    } else {
        let all_non_merges = count_commits(runner, repo_path, &["--no-merges", &range])?;
        let symmetric_range = format!("{}...{}", onto.oid, current.head_oid);
        let kept_non_merges = count_commits(
            runner,
            repo_path,
            &[
                "--cherry-pick",
                "--right-only",
                "--no-merges",
                &symmetric_range,
            ],
        )?;
        (
            kept_non_merges,
            all_non_merges.saturating_sub(kept_non_merges),
        )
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
        branch_ref: current.ref_name,
        onto: onto.short_name,
        onto_ref: onto.ref_name,
        head_oid: current.head_oid,
        onto_oid: onto.oid,
        replayed_commit_count,
        merge_commit_count,
        skipped_commit_count,
        upstream,
        upstream_commit_count,
    })
}

/// Rebases the current branch onto `onto_ref` with a plain `git rebase`,
/// refusing when the checked-out branch, target commit, or pushed upstream
/// commits changed since inspection, or when ignored files would be overwritten
/// (AC-056, AC-061).
pub(crate) fn rebase_current_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
    args: &RebaseBranchArgs<'_>,
) -> Result<OperationActionResult, CommandError> {
    ensure_no_operation_in_progress(runner, repo_path)?;
    let current = read_current_branch(runner, repo_path, "rebase")?;
    ensure_current_branch_matches(
        &current,
        args.expected_branch_ref,
        args.expected_head_oid,
        "since the rebase was reviewed",
    )?;
    let onto = resolve_branch_target(runner, repo_path, args.onto_ref)?;
    if onto.ref_name == current.ref_name {
        return Err(CommandError::internal(format!(
            "Cannot rebase {} onto itself.",
            current.name
        )));
    }
    ensure_target_unchanged(&onto, args.expected_onto_oid)?;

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
        if live_upstream_count > args.expected_upstream_commit_count {
            return Err(CommandError::internal(format!(
                "Commits on {upstream_name} changed since the rebase was reviewed. Try again."
            )));
        }
    }

    if !already_linearly_on_onto {
        let mut touched_paths = BTreeSet::new();
        collect_diff_paths(
            runner,
            repo_path,
            &current.head_oid,
            &onto.oid,
            &mut touched_paths,
        )?;
        let log_paths = runner.run_git(
            repo_path,
            GitRunMode::Read,
            [
                "log",
                "--format=",
                "--name-only",
                "-z",
                "--no-merges",
                &range,
                "--",
            ],
        )?;
        collect_nul_paths(&log_paths.stdout, &mut touched_paths);
        ensure_no_ignored_collision(runner, repo_path, &touched_paths, "rebase")?;
    }

    // Canopy's rebase is plain and scoped to the reviewed current branch:
    // `--no-rebase-merges` honors the merge-drop warning, `--no-update-refs`
    // avoids silently force-updating stacked branches, and `&onto.oid` pins the
    // exact validated target commit.
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Mutation,
        [
            "rebase",
            "--no-rebase-merges",
            "--no-update-refs",
            "--end-of-options",
            &onto.oid,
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
    args: &CherryPickArgs<'_>,
) -> Result<OperationActionResult, CommandError> {
    if !is_valid_commit_oid(args.commit) {
        return Err(CommandError::internal(format!(
            "`{}` is not a full commit hash.",
            args.commit
        )));
    }
    ensure_no_operation_in_progress(runner, repo_path)?;
    let live_head_ref = read_symbolic_head(runner, repo_path)?;
    let Some(head_oid) = resolve_commit(runner, repo_path, "HEAD")? else {
        return Err(CommandError::internal(
            "Cannot cherry-pick before the current branch has a commit.",
        ));
    };
    if live_head_ref.as_deref() != args.expected_head_ref || head_oid != args.expected_head_oid {
        return Err(CommandError::internal(
            "The current checkout changed since the menu was opened. Reload and try again.",
        ));
    }
    let Some(oid) = resolve_commit(runner, repo_path, args.commit)? else {
        return Err(CommandError::internal(format!(
            "Commit {} is not in this repository.",
            args.commit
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

    let diff_tree = runner.run_git(
        repo_path,
        GitRunMode::Read,
        [
            "diff-tree",
            "--no-commit-id",
            "--name-only",
            "-r",
            "-z",
            "--root",
            "--end-of-options",
            &oid,
            "--",
        ],
    )?;
    let mut touched_paths = BTreeSet::new();
    collect_nul_paths(&diff_tree.stdout, &mut touched_paths);
    ensure_no_ignored_collision(runner, repo_path, &touched_paths, "cherry-pick")?;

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

        let result = merge_branch(
            &runner,
            &dir,
            &MergeBranchArgs {
                branch_ref: "refs/heads/topic",
                expected_oid: &topic_tip,
                expected_head_ref: "refs/heads/main",
                expected_head_oid: &main_tip,
            },
        )
        .expect("merge");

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
        let base_tip = commit_file(&runner, &dir, "base.txt", "base\n");
        git(&runner, &dir, ["switch", "-c", "topic"]);
        let topic_tip = commit_file(&runner, &dir, "topic.txt", "topic\n");
        git(&runner, &dir, ["switch", "main"]);

        let result = merge_branch(
            &runner,
            &dir,
            &MergeBranchArgs {
                branch_ref: "refs/heads/topic",
                expected_oid: &topic_tip,
                expected_head_ref: "refs/heads/main",
                expected_head_oid: &base_tip,
            },
        )
        .expect("merge");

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
        let main_tip = commit_file(&runner, &dir, "shared.txt", "main\n");

        let result = merge_branch(
            &runner,
            &dir,
            &MergeBranchArgs {
                branch_ref: "refs/heads/topic",
                expected_oid: &topic_tip,
                expected_head_ref: "refs/heads/main",
                expected_head_oid: &main_tip,
            },
        )
        .expect("merge");

        assert_eq!(
            result.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Merge,
                conflict_count: 1,
            }
        );
    }

    #[test]
    fn merge_refuses_a_stale_target_or_destination_checkout() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        let main_tip = rev(&runner, &dir, "main");
        let topic_tip = rev(&runner, &dir, "topic");

        let moved_target = merge_branch(
            &runner,
            &dir,
            &MergeBranchArgs {
                branch_ref: "refs/heads/topic",
                expected_oid: &main_tip,
                expected_head_ref: "refs/heads/main",
                expected_head_oid: &main_tip,
            },
        )
        .expect_err("stale target is refused");
        assert!(moved_target.message.contains("moved"));

        git(&runner, &dir, ["switch", "-c", "other", "main"]);
        let wrong_dest = merge_branch(
            &runner,
            &dir,
            &MergeBranchArgs {
                branch_ref: "refs/heads/topic",
                expected_oid: &topic_tip,
                expected_head_ref: "refs/heads/main",
                expected_head_oid: &main_tip,
            },
        )
        .expect_err("changed destination branch is refused");
        assert!(wrong_dest.message.contains("Current branch changed"));
        assert_eq!(rev(&runner, &dir, "HEAD"), main_tip);
    }

    #[test]
    fn rebase_replays_the_current_branch_onto_another() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        git(&runner, &dir, ["switch", "topic"]);
        let main_tip = rev(&runner, &dir, "main");
        let topic_tip = rev(&runner, &dir, "topic");

        let plan = inspect_rebase(
            &runner,
            &dir,
            &InspectRebaseArgs {
                onto_ref: "refs/heads/main",
                expected_onto_oid: &main_tip,
                expected_head_ref: "refs/heads/topic",
                expected_head_oid: &topic_tip,
            },
        )
        .expect("plan");
        assert_eq!(plan.branch, "topic");
        assert_eq!(plan.branch_ref, "refs/heads/topic");
        assert_eq!(plan.onto, "main");
        assert_eq!(plan.replayed_commit_count, 1);
        assert_eq!(plan.merge_commit_count, 0);
        assert_eq!(plan.skipped_commit_count, 0);
        assert_eq!(plan.upstream, None);

        let result = rebase_current_branch(
            &runner,
            &dir,
            &RebaseBranchArgs {
                onto_ref: &plan.onto_ref,
                expected_branch_ref: &plan.branch_ref,
                expected_head_oid: &plan.head_oid,
                expected_onto_oid: &plan.onto_oid,
                expected_upstream_commit_count: plan.upstream_commit_count,
            },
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
    fn rebase_refuses_when_branch_switched_at_same_tip_or_moved() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        git(&runner, &dir, ["switch", "topic"]);
        let main_tip = rev(&runner, &dir, "main");
        let topic_tip = rev(&runner, &dir, "topic");
        let plan = inspect_rebase(
            &runner,
            &dir,
            &InspectRebaseArgs {
                onto_ref: "refs/heads/main",
                expected_onto_oid: &main_tip,
                expected_head_ref: "refs/heads/topic",
                expected_head_oid: &topic_tip,
            },
        )
        .expect("plan");

        // Switch to a different branch pointing to the exact same commit OID.
        git(&runner, &dir, ["switch", "-c", "backup"]);
        let switched_error = rebase_current_branch(
            &runner,
            &dir,
            &RebaseBranchArgs {
                onto_ref: &plan.onto_ref,
                expected_branch_ref: &plan.branch_ref,
                expected_head_oid: &plan.head_oid,
                expected_onto_oid: &plan.onto_oid,
                expected_upstream_commit_count: plan.upstream_commit_count,
            },
        )
        .expect_err("switched branch at same tip must be refused");
        assert!(switched_error.message.contains("Current branch changed"));
        assert_eq!(rev(&runner, &dir, "backup"), topic_tip);

        // Switch back to topic and advance it.
        git(&runner, &dir, ["switch", "topic"]);
        let moved_tip = commit_file(&runner, &dir, "later.txt", "later\n");
        let moved_error = rebase_current_branch(
            &runner,
            &dir,
            &RebaseBranchArgs {
                onto_ref: &plan.onto_ref,
                expected_branch_ref: &plan.branch_ref,
                expected_head_oid: &plan.head_oid,
                expected_onto_oid: &plan.onto_oid,
                expected_upstream_commit_count: plan.upstream_commit_count,
            },
        )
        .expect_err("stale plan is refused");
        assert!(moved_error.message.contains("moved"));
        assert_eq!(rev(&runner, &dir, "HEAD"), moved_tip);
    }

    #[test]
    fn inspect_rebase_detects_merge_commits_and_patch_equivalent_skips() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        let main_tip = rev(&runner, &dir, "main");
        git(&runner, &dir, ["switch", "-c", "feature", "topic"]);
        git(&runner, &dir, ["switch", "-c", "side", "topic"]);
        commit_file(&runner, &dir, "side.txt", "side\n");
        git(&runner, &dir, ["switch", "feature"]);
        commit_file(&runner, &dir, "feature.txt", "feature\n");
        git(&runner, &dir, ["merge", "--no-edit", "side"]);
        let feature_tip = rev(&runner, &dir, "HEAD");

        let plan = inspect_rebase(
            &runner,
            &dir,
            &InspectRebaseArgs {
                onto_ref: "refs/heads/main",
                expected_onto_oid: &main_tip,
                expected_head_ref: "refs/heads/feature",
                expected_head_oid: &feature_tip,
            },
        )
        .expect("plan");

        assert_eq!(plan.merge_commit_count, 1);
        assert_eq!(plan.replayed_commit_count, 3);
        assert_eq!(plan.skipped_commit_count, 0);

        // Cherry-pick + revert `topic` onto `main`: plain rebase skips `topic`.
        let topic_tip = rev(&runner, &dir, "topic");
        git(&runner, &dir, ["switch", "main"]);
        git(&runner, &dir, ["cherry-pick", &topic_tip]);
        git(&runner, &dir, ["revert", "--no-edit", "HEAD"]);
        let new_main_tip = rev(&runner, &dir, "main");
        git(&runner, &dir, ["switch", "topic"]);

        let skip_plan = inspect_rebase(
            &runner,
            &dir,
            &InspectRebaseArgs {
                onto_ref: "refs/heads/main",
                expected_onto_oid: &new_main_tip,
                expected_head_ref: "refs/heads/topic",
                expected_head_oid: &topic_tip,
            },
        )
        .expect("skip plan");
        assert_eq!(skip_plan.replayed_commit_count, 0);
        assert_eq!(skip_plan.skipped_commit_count, 1);
    }

    #[test]
    fn rebase_does_not_move_stacked_branches_even_with_update_refs_enabled() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        git(&runner, &dir, ["config", "rebase.updateRefs", "true"]);
        git(&runner, &dir, ["switch", "topic"]);
        git(&runner, &dir, ["branch", "stacked", "topic"]);
        let stacked_before = rev(&runner, &dir, "stacked");
        let topic_tip = commit_file(&runner, &dir, "topic2.txt", "topic2\n");
        let main_tip = rev(&runner, &dir, "main");

        let plan = inspect_rebase(
            &runner,
            &dir,
            &InspectRebaseArgs {
                onto_ref: "refs/heads/main",
                expected_onto_oid: &main_tip,
                expected_head_ref: "refs/heads/topic",
                expected_head_oid: &topic_tip,
            },
        )
        .expect("plan");
        rebase_current_branch(
            &runner,
            &dir,
            &RebaseBranchArgs {
                onto_ref: &plan.onto_ref,
                expected_branch_ref: &plan.branch_ref,
                expected_head_oid: &plan.head_oid,
                expected_onto_oid: &plan.onto_oid,
                expected_upstream_commit_count: plan.upstream_commit_count,
            },
        )
        .expect("rebase");

        assert_eq!(rev(&runner, &dir, "stacked"), stacked_before);
    }

    #[test]
    fn inspect_rebase_counts_commits_already_on_the_upstream() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        let main_tip = rev(&runner, &dir, "main");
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
        let upstream_tip = rev(&runner, &dir, "origin/topic");
        let topic_tip = commit_file(&runner, &dir, "local.txt", "local\n");

        let pushed = inspect_rebase(
            &runner,
            &dir,
            &InspectRebaseArgs {
                onto_ref: "refs/heads/main",
                expected_onto_oid: &main_tip,
                expected_head_ref: "refs/heads/topic",
                expected_head_oid: &topic_tip,
            },
        )
        .expect("plan");
        assert_eq!(pushed.upstream.as_deref(), Some("origin/topic"));
        assert_eq!(pushed.replayed_commit_count, 2);
        assert_eq!(pushed.upstream_commit_count, 1);

        // Rebasing onto the upstream itself is a no-op when linearly ahead,
        // and even after divergence rewrites only the unpushed local commit.
        let onto_upstream = inspect_rebase(
            &runner,
            &dir,
            &InspectRebaseArgs {
                onto_ref: "refs/remotes/origin/topic",
                expected_onto_oid: &upstream_tip,
                expected_head_ref: "refs/heads/topic",
                expected_head_oid: &topic_tip,
            },
        )
        .expect("plan");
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

        let onto_diverged_upstream = inspect_rebase(
            &runner,
            &dir,
            &InspectRebaseArgs {
                onto_ref: "refs/remotes/origin/topic",
                expected_onto_oid: &remote_tip,
                expected_head_ref: "refs/heads/topic",
                expected_head_oid: &topic_tip,
            },
        )
        .expect("plan");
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

        let result = cherry_pick_commit(
            &runner,
            &dir,
            &CherryPickArgs {
                commit: &topic_tip,
                expected_head_ref: Some("refs/heads/main"),
                expected_head_oid: &main_tip,
            },
        )
        .expect("cherry-pick");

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

        let error = cherry_pick_commit(
            &runner,
            &dir,
            &CherryPickArgs {
                commit: &merge_commit,
                expected_head_ref: Some("refs/heads/topic"),
                expected_head_oid: &topic_tip,
            },
        )
        .expect_err("merge commit is refused");

        assert!(error.message.contains("merge commit"));
        assert!(error.message.contains("mainline"));
        assert_eq!(rev(&runner, &dir, "HEAD"), topic_tip);
    }

    #[test]
    fn cherry_pick_refuses_a_commit_already_on_the_branch() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        let main_tip = rev(&runner, &dir, "main");
        let base = rev(&runner, &dir, "main^");

        let error = cherry_pick_commit(
            &runner,
            &dir,
            &CherryPickArgs {
                commit: &base,
                expected_head_ref: Some("refs/heads/main"),
                expected_head_oid: &main_tip,
            },
        )
        .expect_err("ancestor is refused");

        assert!(error.message.contains("already on the current branch"));
    }

    #[test]
    fn protects_ignored_files_before_merge_rebase_and_cherry_pick() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = temp.path().join("repo");
        init_repo(&runner, &dir);
        commit_file(&runner, &dir, ".gitignore", ".env\n");
        git(&runner, &dir, ["switch", "-c", "topic"]);
        fs::write(dir.join(".env"), "TRACKED_SECRET=1\n").expect("write tracked env");
        git(&runner, &dir, ["add", "-f", ".env"]);
        git(&runner, &dir, ["commit", "-m", "track env"]);
        let topic_tip = rev(&runner, &dir, "HEAD");

        git(&runner, &dir, ["switch", "main"]);
        let main_tip = commit_file(&runner, &dir, "main.txt", "main\n");
        fs::write(dir.join(".env"), "LOCAL_SECRET=keep\n").expect("write ignored env");

        // Non-fast-forward merge must refuse without overwriting `.env`.
        let merge_err = merge_branch(
            &runner,
            &dir,
            &MergeBranchArgs {
                branch_ref: "refs/heads/topic",
                expected_oid: &topic_tip,
                expected_head_ref: "refs/heads/main",
                expected_head_oid: &main_tip,
            },
        )
        .expect_err("merge must protect ignored file");
        assert!(merge_err.message.contains(".env"));
        assert_eq!(
            fs::read_to_string(dir.join(".env")).expect("read env"),
            "LOCAL_SECRET=keep\n"
        );

        // Cherry-pick must refuse without overwriting `.env`.
        let pick_err = cherry_pick_commit(
            &runner,
            &dir,
            &CherryPickArgs {
                commit: &topic_tip,
                expected_head_ref: Some("refs/heads/main"),
                expected_head_oid: &main_tip,
            },
        )
        .expect_err("cherry-pick must protect ignored file");
        assert!(pick_err.message.contains(".env"));
        assert_eq!(
            fs::read_to_string(dir.join(".env")).expect("read env"),
            "LOCAL_SECRET=keep\n"
        );

        // Rebase onto `topic` must refuse without overwriting `.env`.
        let plan = inspect_rebase(
            &runner,
            &dir,
            &InspectRebaseArgs {
                onto_ref: "refs/heads/topic",
                expected_onto_oid: &topic_tip,
                expected_head_ref: "refs/heads/main",
                expected_head_oid: &main_tip,
            },
        )
        .expect("plan");
        let rebase_err = rebase_current_branch(
            &runner,
            &dir,
            &RebaseBranchArgs {
                onto_ref: &plan.onto_ref,
                expected_branch_ref: &plan.branch_ref,
                expected_head_oid: &plan.head_oid,
                expected_onto_oid: &plan.onto_oid,
                expected_upstream_commit_count: plan.upstream_commit_count,
            },
        )
        .expect_err("rebase must protect ignored file");
        assert!(rebase_err.message.contains(".env"));
        assert_eq!(
            fs::read_to_string(dir.join(".env")).expect("read env"),
            "LOCAL_SECRET=keep\n"
        );
    }

    #[test]
    fn inspect_rebase_skips_warning_when_linear_branch_is_already_on_onto() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = temp.path().join("repo");
        init_repo(&runner, &dir);
        let base_tip = commit_file(&runner, &dir, "base.txt", "base\n");
        git(&runner, &dir, ["switch", "-c", "topic"]);
        let topic_tip = commit_file(&runner, &dir, "topic.txt", "topic\n");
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

        let plan = inspect_rebase(
            &runner,
            &dir,
            &InspectRebaseArgs {
                onto_ref: "refs/heads/main",
                expected_onto_oid: &base_tip,
                expected_head_ref: "refs/heads/topic",
                expected_head_oid: &topic_tip,
            },
        )
        .expect("plan");
        assert_eq!(plan.replayed_commit_count, 0);
        assert_eq!(plan.merge_commit_count, 0);
        assert_eq!(plan.skipped_commit_count, 0);
        assert_eq!(plan.upstream_commit_count, 0);
    }

    #[test]
    fn rebase_refuses_when_commits_were_pushed_after_inspection() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        let main_tip = rev(&runner, &dir, "main");
        git(&runner, &dir, ["switch", "topic"]);
        let topic_tip = rev(&runner, &dir, "topic");
        let plan = inspect_rebase(
            &runner,
            &dir,
            &InspectRebaseArgs {
                onto_ref: "refs/heads/main",
                expected_onto_oid: &main_tip,
                expected_head_ref: "refs/heads/topic",
                expected_head_oid: &topic_tip,
            },
        )
        .expect("plan");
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
            &RebaseBranchArgs {
                onto_ref: &plan.onto_ref,
                expected_branch_ref: &plan.branch_ref,
                expected_head_oid: &plan.head_oid,
                expected_onto_oid: &plan.onto_oid,
                expected_upstream_commit_count: plan.upstream_commit_count,
            },
        )
        .expect_err("newly pushed commits require re-confirmation");
        assert!(error.message.contains("origin/topic"));
    }

    #[test]
    fn merge_handles_ambiguous_branch_and_tag_name() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let dir = diverged_repo(&runner, &temp);
        let main_tip = rev(&runner, &dir, "main");
        let topic_tip = rev(&runner, &dir, "topic");
        git(&runner, &dir, ["tag", "topic", "main"]);

        let result = merge_branch(
            &runner,
            &dir,
            &MergeBranchArgs {
                branch_ref: "refs/heads/topic",
                expected_oid: &topic_tip,
                expected_head_ref: "refs/heads/main",
                expected_head_oid: &main_tip,
            },
        )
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

        let merged = merge_branch(
            &runner,
            &dir,
            &MergeBranchArgs {
                branch_ref: "refs/heads/topic",
                expected_oid: &topic_tip,
                expected_head_ref: "refs/heads/main",
                expected_head_oid: &main_tip,
            },
        )
        .expect("merge");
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
        let plan = inspect_rebase(
            &runner,
            &dir,
            &InspectRebaseArgs {
                onto_ref: "refs/heads/main",
                expected_onto_oid: &main_tip,
                expected_head_ref: "refs/heads/topic",
                expected_head_oid: &topic_tip,
            },
        )
        .expect("plan");
        let rebased = rebase_current_branch(
            &runner,
            &dir,
            &RebaseBranchArgs {
                onto_ref: &plan.onto_ref,
                expected_branch_ref: &plan.branch_ref,
                expected_head_oid: &plan.head_oid,
                expected_onto_oid: &plan.onto_oid,
                expected_upstream_commit_count: plan.upstream_commit_count,
            },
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
        let picked = cherry_pick_commit(
            &runner,
            &dir,
            &CherryPickArgs {
                commit: &topic_tip,
                expected_head_ref: Some("refs/heads/main"),
                expected_head_oid: &main_tip,
            },
        )
        .expect("cherry-pick");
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
