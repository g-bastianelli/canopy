use std::ffi::OsStr;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass, combine_output};
use crate::git::interactive_rebase::{
    CANOPY_REBASE_DIR_ENV, INTERACTIVE_REBASE_MESSAGE_EDITOR_CMD, active_interactive_rebase_dir,
    ensure_resume_safe_for_canopy_rebase,
};
use crate::git::runner::{GitRunMode, ProcessOutput, ProcessRunner};
use crate::git::status::{
    RepositoryOperation, WorkingCopyStatus, read_working_copy_status, resolve_git_dir,
};

/// Outcome of continuing, skipping, or aborting a multi-step git operation
/// (AC-078, AC-079, AC-092, AC-063).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OperationActionOutcome {
    Completed,
    #[serde(rename_all = "camelCase")]
    StoppedWithConflicts {
        operation: RepositoryOperation,
        conflict_count: u32,
    },
    #[serde(rename_all = "camelCase")]
    StoppedWithoutConflicts {
        operation: RepositoryOperation,
        can_skip_operation: bool,
    },
}

/// Result returned to the frontend after running a continue, skip, or abort command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OperationActionResult {
    pub operation: RepositoryOperation,
    pub command: String,
    pub outcome: OperationActionOutcome,
    pub notice: Option<String>,
}

fn format_operation_label(operation: RepositoryOperation) -> &'static str {
    match operation {
        RepositoryOperation::None => "none",
        RepositoryOperation::Merge => "merge",
        RepositoryOperation::Rebase => "rebase",
        RepositoryOperation::CherryPick => "cherry-pick",
    }
}

fn validate_active_operation(
    status: &WorkingCopyStatus,
    expected_operation: Option<RepositoryOperation>,
    expected_identity: Option<&str>,
    action: &str,
) -> Result<RepositoryOperation, CommandError> {
    if status.operation == RepositoryOperation::None {
        return Err(CommandError::internal(format!(
            "Cannot {action} because no merge, rebase, or cherry-pick is in progress."
        )));
    }
    if let Some(expected) = expected_operation
        && expected != status.operation
    {
        return Err(CommandError::internal(format!(
            "Expected a {} in progress before {action}, but found {}.",
            format_operation_label(expected),
            format_operation_label(status.operation)
        )));
    }
    if let Some(expected_id) = expected_identity
        && status.operation_identity.as_deref() != Some(expected_id)
    {
        return Err(CommandError::internal(format!(
            "The {} in progress changed before {action} started. Reload and confirm again.",
            format_operation_label(status.operation)
        )));
    }
    Ok(status.operation)
}

fn count_conflicts(status: &WorkingCopyStatus) -> u32 {
    let count = status
        .entries
        .iter()
        .filter(|entry| entry.conflicted)
        .count();
    u32::try_from(count).unwrap_or(u32::MAX)
}

const EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

#[derive(Debug, Clone, Default)]
struct PreContinueStashState {
    autostash_oid: Option<String>,
    before_stash_oid: Option<String>,
}

fn read_rev_parse_oid_opt(runner: &ProcessRunner, repo_path: &Path, rev: &str) -> Option<String> {
    let output = runner
        .run_git_output(
            repo_path,
            GitRunMode::Read,
            ["rev-parse", "--verify", "--quiet", rev],
        )
        .ok()?;
    if !output.success {
        return None;
    }
    let trimmed = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    (!trimmed.is_empty()).then_some(trimmed)
}

fn read_autostash_oid(git_dir: &Path) -> Option<String> {
    for rel in ["rebase-merge/autostash", "rebase-apply/autostash"] {
        if let Ok(bytes) = fs::read(git_dir.join(rel)) {
            let trimmed = String::from_utf8_lossy(&bytes).trim().to_owned();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

fn capture_pre_continue_stash_state(
    runner: &ProcessRunner,
    repo_path: &Path,
    operation: RepositoryOperation,
) -> PreContinueStashState {
    if operation != RepositoryOperation::Rebase {
        return PreContinueStashState::default();
    }
    let autostash_oid = resolve_git_dir(runner, repo_path)
        .ok()
        .and_then(|git_dir| read_autostash_oid(&git_dir));
    let before_stash_oid = autostash_oid
        .as_ref()
        .and_then(|_| read_rev_parse_oid_opt(runner, repo_path, "refs/stash"));
    PreContinueStashState {
        autostash_oid,
        before_stash_oid,
    }
}

fn autostash_left_unapplied_notice(
    runner: &ProcessRunner,
    repo_path: &Path,
    stash_state: &PreContinueStashState,
    output: &ProcessOutput,
) -> Option<String> {
    let autostash_oid = stash_state.autostash_oid.as_deref()?;
    let after_stash_oid = read_rev_parse_oid_opt(runner, repo_path, "refs/stash")?;
    let stash_retained = after_stash_oid == autostash_oid
        || stash_state.before_stash_oid.as_deref() != Some(after_stash_oid.as_str());
    if !stash_retained {
        return None;
    }
    let combined = combine_output(&output.stdout, &output.stderr);
    Some(if combined.is_empty() {
        "Applying autostash did not succeed; your changes were saved in the stash list.".to_owned()
    } else {
        combined
    })
}

fn read_stopped_commit_oid(
    runner: &ProcessRunner,
    repo_path: &Path,
    git_dir: &Path,
    operation: RepositoryOperation,
) -> Option<String> {
    match operation {
        RepositoryOperation::CherryPick => {
            read_rev_parse_oid_opt(runner, repo_path, "CHERRY_PICK_HEAD")
        }
        RepositoryOperation::Rebase => {
            for rel in ["rebase-merge/stopped-sha", "rebase-apply/original-commit"] {
                if let Ok(bytes) = fs::read(git_dir.join(rel)) {
                    let trimmed = String::from_utf8_lossy(&bytes).trim().to_owned();
                    if !trimmed.is_empty() {
                        return Some(trimmed);
                    }
                }
            }
            read_rev_parse_oid_opt(runner, repo_path, "CHERRY_PICK_HEAD")
                .or_else(|| read_rev_parse_oid_opt(runner, repo_path, "REBASE_HEAD"))
        }
        RepositoryOperation::None | RepositoryOperation::Merge => None,
    }
}

/// Checks whether the stopped commit would leave `HEAD^{tree}` completely
/// unchanged when replayed onto `HEAD`, avoiding false empty-commit stops when
/// `rebase --apply` fails on a non-empty patch (e.g. an untracked collision).
fn is_stopped_commit_empty_against_head(
    runner: &ProcessRunner,
    repo_path: &Path,
    operation: RepositoryOperation,
) -> bool {
    let Ok(git_dir) = resolve_git_dir(runner, repo_path) else {
        return false;
    };
    let Some(commit_oid) = read_stopped_commit_oid(runner, repo_path, &git_dir, operation) else {
        return false;
    };
    let Some(head_tree) = read_rev_parse_oid_opt(runner, repo_path, "HEAD^{tree}") else {
        return false;
    };
    let parent_rev = format!("{commit_oid}^");
    let base_rev = read_rev_parse_oid_opt(runner, repo_path, &parent_rev)
        .unwrap_or_else(|| EMPTY_TREE_OID.to_owned());
    let Ok(merge_out) = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        [
            "merge-tree",
            "--write-tree",
            &format!("--merge-base={base_rev}"),
            "HEAD",
            &commit_oid,
        ],
    ) else {
        return false;
    };
    if !merge_out.success {
        return false;
    }
    let result_tree = String::from_utf8_lossy(&merge_out.stdout)
        .lines()
        .next()
        .unwrap_or_default()
        .trim()
        .to_owned();
    !result_tree.is_empty() && result_tree == head_tree
}

fn classify_step_outcome(
    runner: &ProcessRunner,
    repo_path: &Path,
    started_operation: RepositoryOperation,
    before_identity: Option<&str>,
    stash_state: &PreContinueStashState,
    output: ProcessOutput,
) -> Result<OperationActionResult, CommandError> {
    if output.success {
        let after = read_working_copy_status(runner, repo_path)?;
        let conflict_count = count_conflicts(&after);
        let (outcome, notice) = if conflict_count > 0 {
            // Rebase `--autostash` can clear the rebase state on exit 0 and
            // leave conflicts from reapplying the autostash.
            let notice = (after.operation == RepositoryOperation::None)
                .then(|| combine_output(&output.stdout, &output.stderr))
                .filter(|text| !text.is_empty());
            (
                OperationActionOutcome::StoppedWithConflicts {
                    operation: after.operation,
                    conflict_count,
                },
                notice,
            )
        } else if after.operation == RepositoryOperation::None {
            let notice = autostash_left_unapplied_notice(runner, repo_path, stash_state, &output);
            (OperationActionOutcome::Completed, notice)
        } else {
            (
                OperationActionOutcome::StoppedWithoutConflicts {
                    operation: after.operation,
                    can_skip_operation: after.can_skip_operation,
                },
                None,
            )
        };
        return Ok(OperationActionResult {
            operation: started_operation,
            command: output.command,
            outcome,
            notice,
        });
    }

    if let Some(lock_path) = runner.detect_index_lock(repo_path) {
        return Err(CommandError::from_git_failure(
            output.command,
            output.exit_code,
            &output.stdout,
            &output.stderr,
            FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            },
        ));
    }

    if let Ok(after) = read_working_copy_status(runner, repo_path) {
        let conflict_count = count_conflicts(&after);
        if after.operation != RepositoryOperation::None && conflict_count > 0 {
            return Ok(OperationActionResult {
                operation: started_operation,
                command: output.command,
                outcome: OperationActionOutcome::StoppedWithConflicts {
                    operation: after.operation,
                    conflict_count,
                },
                notice: None,
            });
        }
        if after.operation != RepositoryOperation::None
            && after.can_skip_operation
            && after.operation_identity.as_deref() != before_identity
            && is_stopped_commit_empty_against_head(runner, repo_path, after.operation)
        {
            return Ok(OperationActionResult {
                operation: started_operation,
                command: output.command,
                outcome: OperationActionOutcome::StoppedWithoutConflicts {
                    operation: after.operation,
                    can_skip_operation: true,
                },
                notice: None,
            });
        }
    }

    Err(CommandError::from_git_failure(
        output.command,
        output.exit_code,
        &output.stdout,
        &output.stderr,
        FailureClass::Other,
    ))
}

/// Classifies the result of starting a merge, rebase, or cherry-pick with the
/// rules Continue uses, so a stop on conflicts reaches the banner (AC-062).
pub(crate) fn classify_started_operation(
    runner: &ProcessRunner,
    repo_path: &Path,
    operation: RepositoryOperation,
    output: ProcessOutput,
) -> Result<OperationActionResult, CommandError> {
    classify_step_outcome(
        runner,
        repo_path,
        operation,
        None,
        &PreContinueStashState::default(),
        output,
    )
}

/// Continues an active merge, rebase, or cherry-pick once all conflicts are
/// resolved, preserving git's prepared commit message and suppressing editors
/// (AC-078, AC-079, AC-093, D8).
pub(crate) fn continue_operation(
    runner: &ProcessRunner,
    repo_path: &Path,
    expected_operation: Option<RepositoryOperation>,
    expected_operation_identity: Option<&str>,
) -> Result<OperationActionResult, CommandError> {
    let status = read_working_copy_status(runner, repo_path)?;
    let operation = validate_active_operation(
        &status,
        expected_operation,
        expected_operation_identity,
        "continue",
    )?;

    let conflict_count = count_conflicts(&status);
    if conflict_count > 0 {
        return Err(CommandError::internal(format!(
            "Cannot continue {} while {conflict_count} conflicted {} unresolved.",
            format_operation_label(operation),
            if conflict_count == 1 {
                "file remains"
            } else {
                "files remain"
            }
        )));
    }

    let args = match operation {
        RepositoryOperation::Merge => ["merge", "--continue"],
        RepositoryOperation::Rebase => ["rebase", "--continue"],
        RepositoryOperation::CherryPick => ["cherry-pick", "--continue"],
        RepositoryOperation::None => unreachable!(),
    };

    let stash_state = capture_pre_continue_stash_state(runner, repo_path, operation);
    let output = run_rebase_or_operation_step(runner, repo_path, operation, args, false)?;
    classify_step_outcome(
        runner,
        repo_path,
        operation,
        status.operation_identity.as_deref(),
        &stash_state,
        output,
    )
}

/// Skips the current empty commit in an active rebase or cherry-pick
/// (AC-092, AC-079, AC-093).
pub(crate) fn skip_operation(
    runner: &ProcessRunner,
    repo_path: &Path,
    expected_operation: Option<RepositoryOperation>,
    expected_operation_identity: Option<&str>,
) -> Result<OperationActionResult, CommandError> {
    let status = read_working_copy_status(runner, repo_path)?;
    let operation = validate_active_operation(
        &status,
        expected_operation,
        expected_operation_identity,
        "skip",
    )?;

    let args = match operation {
        RepositoryOperation::Rebase => ["rebase", "--skip"],
        RepositoryOperation::CherryPick => ["cherry-pick", "--skip"],
        RepositoryOperation::Merge => {
            return Err(CommandError::internal(
                "Skip is only supported for rebase and cherry-pick operations.",
            ));
        }
        RepositoryOperation::None => unreachable!(),
    };

    if !status.can_skip_operation {
        return Err(CommandError::internal(format!(
            "Cannot skip {} because changes remain to commit, tracked unstaged edits exist, or conflicts are unresolved.",
            format_operation_label(operation)
        )));
    }

    let output = run_rebase_or_operation_step(runner, repo_path, operation, args, true)?;
    classify_step_outcome(
        runner,
        repo_path,
        operation,
        status.operation_identity.as_deref(),
        &PreContinueStashState::default(),
        output,
    )
}

/// Runs a `--continue` or `--skip` step, wiring Canopy's interactive-rebase
/// message editor when continuing or skipping an interactive rebase started by
/// Canopy so reword and squash messages survive verbatim (AC-078, AC-090, D8)
/// and guarding against amending the base commit outside the rebase range.
fn run_rebase_or_operation_step(
    runner: &ProcessRunner,
    repo_path: &Path,
    operation: RepositoryOperation,
    args: [&str; 2],
    is_skip: bool,
) -> Result<ProcessOutput, CommandError> {
    if operation == RepositoryOperation::Rebase
        && let Some(canopy_rebase_dir) = active_interactive_rebase_dir(runner, repo_path)
    {
        ensure_resume_safe_for_canopy_rebase(runner, repo_path, &canopy_rebase_dir, is_skip)?;
        let env_overrides: [(&str, &OsStr); 2] = [
            (CANOPY_REBASE_DIR_ENV, canopy_rebase_dir.as_os_str()),
            (
                "GIT_EDITOR",
                OsStr::new(INTERACTIVE_REBASE_MESSAGE_EDITOR_CMD),
            ),
        ];
        return runner.run_git_output_with_env(
            repo_path,
            GitRunMode::Mutation,
            ["-c", "commit.cleanup=verbatim", args[0], args[1]],
            env_overrides,
        );
    }
    runner.run_git_output(repo_path, GitRunMode::Mutation, args)
}

/// Aborts an active merge, rebase, or cherry-pick, restoring the repository to
/// its state before the operation (AC-063, AC-093).
pub(crate) fn abort_operation(
    runner: &ProcessRunner,
    repo_path: &Path,
    expected_operation: Option<RepositoryOperation>,
    expected_operation_identity: Option<&str>,
) -> Result<OperationActionResult, CommandError> {
    let status = read_working_copy_status(runner, repo_path)?;
    let operation = validate_active_operation(
        &status,
        expected_operation,
        expected_operation_identity,
        "abort",
    )?;

    let args = match operation {
        RepositoryOperation::Merge => ["merge", "--abort"],
        RepositoryOperation::Rebase => ["rebase", "--abort"],
        RepositoryOperation::CherryPick => ["cherry-pick", "--abort"],
        RepositoryOperation::None => unreachable!(),
    };

    let output = runner.run_git(repo_path, GitRunMode::Mutation, args)?;
    Ok(OperationActionResult {
        operation,
        command: output.command,
        outcome: OperationActionOutcome::Completed,
        notice: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::ffi::OsStr;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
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

    fn install_editor_trap(runner: &ProcessRunner, repo_dir: &Path, marker_path: &Path) {
        let script_path = repo_dir.join(".git").join("editor-trap.sh");
        let script = format!("#!/bin/sh\ntouch '{}'\nexit 1\n", marker_path.display());
        fs::write(&script_path, script).expect("write editor trap");
        let mut perms = fs::metadata(&script_path).expect("stat").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script_path, perms).expect("chmod");
        git_run(
            runner,
            repo_dir,
            ["config", "core.editor", &script_path.to_string_lossy()],
        );
    }

    #[test]
    fn integration_merge_continue_completes_without_editor_and_abort_restores_head() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "shared.txt", "base\n", "base");
        git_run(&runner, &repo_dir, ["checkout", "-b", "topic"]);
        commit_file(&runner, &repo_dir, "shared.txt", "topic\n", "topic change");
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "shared.txt", "main\n", "main change");
        let pre_merge_head = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        let editor_marker = temp.path().join("editor-ran");
        install_editor_trap(&runner, &repo_dir, &editor_marker);

        let merge_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("start merge");
        assert!(!merge_out.success);

        let merge_status = read_working_copy_status(&runner, &repo_dir).expect("merge status");
        let merge_id = merge_status
            .operation_identity
            .clone()
            .expect("merge identity");

        // Mismatched operation identity must be refused (protects Abort confirmation).
        let mismatch = abort_operation(
            &runner,
            &repo_dir,
            Some(RepositoryOperation::Merge),
            Some("merge:stale-identity"),
        )
        .expect_err("must refuse stale identity");
        assert!(mismatch.message.contains("changed"));

        // Cannot continue while conflicts remain.
        let blocked = continue_operation(
            &runner,
            &repo_dir,
            Some(RepositoryOperation::Merge),
            Some(&merge_id),
        )
        .expect_err("must refuse continue with conflicts");
        assert!(blocked.message.contains("conflicted"));

        // Abort with matching identity restores pre-merge HEAD and working tree (AC-063).
        let aborted = abort_operation(
            &runner,
            &repo_dir,
            Some(RepositoryOperation::Merge),
            Some(&merge_id),
        )
        .expect("abort merge");
        assert_eq!(aborted.operation, RepositoryOperation::Merge);
        assert_eq!(aborted.outcome, OperationActionOutcome::Completed);
        assert_eq!(
            git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]),
            pre_merge_head
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("shared.txt")).expect("read shared"),
            "main\n"
        );
        assert_eq!(
            read_working_copy_status(&runner, &repo_dir)
                .expect("status after abort")
                .operation,
            RepositoryOperation::None
        );

        // Start merge again, resolve, and continue without triggering editor (AC-078).
        let merge_out_2 = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("start merge again");
        assert!(!merge_out_2.success);
        fs::write(repo_dir.join("shared.txt"), "resolved merge\n").expect("resolve merge");
        git_run(&runner, &repo_dir, ["add", "shared.txt"]);

        let continued =
            continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Merge), None)
                .expect("continue merge");
        assert_eq!(continued.operation, RepositoryOperation::Merge);
        assert_eq!(continued.command, "git merge --continue");
        assert_eq!(continued.outcome, OperationActionOutcome::Completed);
        assert_eq!(continued.notice, None);
        assert!(!editor_marker.exists(), "core.editor must never be invoked");

        let commit_msg = git_run(&runner, &repo_dir, ["log", "-1", "--format=%B"]);
        assert!(commit_msg.contains("Merge branch 'topic'"));
        assert_eq!(
            read_working_copy_status(&runner, &repo_dir)
                .expect("clean after merge")
                .operation,
            RepositoryOperation::None
        );
    }

    fn setup_two_commit_rebase_conflict(
        runner: &ProcessRunner,
        repo_dir: &Path,
        editor_marker: &Path,
    ) -> String {
        init_repo(runner, repo_dir);
        commit_file(runner, repo_dir, "a.txt", "base a\n", "base a");
        commit_file(runner, repo_dir, "b.txt", "base b\n", "base b");

        git_run(runner, repo_dir, ["checkout", "-b", "topic"]);
        commit_file(runner, repo_dir, "a.txt", "topic a\n", "first topic commit");
        commit_file(
            runner,
            repo_dir,
            "b.txt",
            "topic b\n",
            "second topic commit",
        );
        let original_topic_head = git_run(runner, repo_dir, ["rev-parse", "HEAD"]);

        git_run(runner, repo_dir, ["checkout", "main"]);
        commit_file(runner, repo_dir, "a.txt", "main a\n", "main a");
        commit_file(runner, repo_dir, "b.txt", "main b\n", "main b");

        install_editor_trap(runner, repo_dir, editor_marker);
        git_run(runner, repo_dir, ["checkout", "topic"]);
        original_topic_head
    }

    #[test]
    fn integration_rebase_continue_to_second_stop_and_skip_empty_commit() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let editor_marker = temp.path().join("editor-ran");
        let _original_topic_head =
            setup_two_commit_rebase_conflict(&runner, &repo_dir, &editor_marker);

        let rebase_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["rebase", "main"])
            .expect("start rebase");
        assert!(!rebase_out.success);

        // Resolve first commit so it keeps changes, then continue -> hits second conflict stop (AC-079).
        fs::write(repo_dir.join("a.txt"), "resolved a\n").expect("resolve a");
        git_run(&runner, &repo_dir, ["add", "a.txt"]);

        let first_continue =
            continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
                .expect("continue to second stop");
        assert_eq!(first_continue.operation, RepositoryOperation::Rebase);
        assert_eq!(
            first_continue.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Rebase,
                conflict_count: 1,
            }
        );

        // Resolve second commit empty, but leave unrelated tracked unstaged edit -> skip must refuse!
        fs::write(repo_dir.join("b.txt"), "main b\n").expect("resolve b to main");
        git_run(&runner, &repo_dir, ["add", "b.txt"]);
        fs::write(repo_dir.join("a.txt"), "unsaved tracked edit\n").expect("dirty tracked a");
        let dirty_skip =
            skip_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
                .expect_err("must refuse skip with tracked unstaged edit");
        assert!(dirty_skip.message.contains("tracked unstaged"));
        git_run(&runner, &repo_dir, ["restore", "--worktree", "a.txt"]);

        let ready_to_skip = read_working_copy_status(&runner, &repo_dir).expect("ready to skip");
        assert!(ready_to_skip.can_skip_operation);
        let skip_id = ready_to_skip.operation_identity.expect("rebase identity");

        let skipped = skip_operation(
            &runner,
            &repo_dir,
            Some(RepositoryOperation::Rebase),
            Some(&skip_id),
        )
        .expect("skip empty second commit");
        assert_eq!(skipped.operation, RepositoryOperation::Rebase);
        assert_eq!(skipped.command, "git rebase --skip");
        assert_eq!(skipped.outcome, OperationActionOutcome::Completed);
        assert!(!editor_marker.exists());
        assert_eq!(
            git_run(&runner, &repo_dir, ["log", "-1", "--format=%s"]),
            "first topic commit"
        );
    }

    #[test]
    fn integration_rebase_continue_completion_abort_and_autostash_conflict() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let editor_marker = temp.path().join("editor-ran");
        let original_topic_head =
            setup_two_commit_rebase_conflict(&runner, &repo_dir, &editor_marker);

        // Abort restores original HEAD and file contents (AC-063).
        let rebase_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["rebase", "main"])
            .expect("start rebase");
        assert!(!rebase_out.success);
        fs::write(repo_dir.join("a.txt"), "resolved a\n").expect("resolve a");
        git_run(&runner, &repo_dir, ["add", "a.txt"]);
        let _ = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("continue to second stop");

        let aborted = abort_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("abort rebase");
        assert_eq!(aborted.outcome, OperationActionOutcome::Completed);
        assert_eq!(
            git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]),
            original_topic_head
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("a.txt")).expect("read a after abort"),
            "topic a\n"
        );

        // Rebase `--autostash` finishing with stash-reapply conflict surfaces conflicts & notice.
        fs::write(repo_dir.join("a.txt"), "autostash local a\n").expect("write dirty a");
        let autostash_rebase = runner
            .run_git_output(
                &repo_dir,
                GitRunMode::Mutation,
                ["rebase", "--autostash", "main"],
            )
            .expect("start autostash rebase");
        assert!(!autostash_rebase.success);
        fs::write(repo_dir.join("a.txt"), "resolved a\n").expect("resolve a");
        git_run(&runner, &repo_dir, ["add", "a.txt"]);
        let _ = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
            .expect("continue to b conflict");
        fs::write(repo_dir.join("b.txt"), "resolved b\n").expect("resolve b");
        git_run(&runner, &repo_dir, ["add", "b.txt"]);
        let autostash_done =
            continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase), None)
                .expect("complete rebase with autostash conflict");
        assert_eq!(
            autostash_done.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::None,
                conflict_count: 1,
            }
        );
        assert!(autostash_done.notice.is_some());
    }

    #[test]
    fn integration_cherry_pick_continue_second_stop_skip_empty_advance_and_abort() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "a.txt", "base a\n", "base a");
        commit_file(&runner, &repo_dir, "b.txt", "base b\n", "base b");

        git_run(&runner, &repo_dir, ["checkout", "-b", "topic"]);
        commit_file(&runner, &repo_dir, "a.txt", "topic a\n", "pick one");
        let sha1 = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);
        commit_file(&runner, &repo_dir, "b.txt", "topic b\n", "pick two");
        let sha2 = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "a.txt", "main a\n", "main a");
        // Put the exact change of `sha2` on `main` so picking `[sha1, sha2]` makes `sha2` empty.
        commit_file(&runner, &repo_dir, "b.txt", "topic b\n", "main b already");
        let pre_pick_head = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        let editor_marker = temp.path().join("editor-ran");
        install_editor_trap(&runner, &repo_dir, &editor_marker);

        // Multi-commit cherry-pick: commit 1 has real changes -> `--continue` commits `sha1`
        // and advances to `sha2` (which exits 1 as empty) -> must return StoppedWithoutConflicts!
        let cp_out = runner
            .run_git_output(
                &repo_dir,
                GitRunMode::Mutation,
                ["cherry-pick", &sha1, &sha2],
            )
            .expect("start cherry-pick");
        assert!(!cp_out.success);

        fs::write(repo_dir.join("a.txt"), "resolved a\n").expect("resolve a");
        git_run(&runner, &repo_dir, ["add", "a.txt"]);
        let advanced = continue_operation(
            &runner,
            &repo_dir,
            Some(RepositoryOperation::CherryPick),
            None,
        )
        .expect("continue commits sha1 and stops on empty sha2");
        assert_eq!(
            advanced.outcome,
            OperationActionOutcome::StoppedWithoutConflicts {
                operation: RepositoryOperation::CherryPick,
                can_skip_operation: true,
            }
        );

        let skipped = skip_operation(
            &runner,
            &repo_dir,
            Some(RepositoryOperation::CherryPick),
            None,
        )
        .expect("skip empty sha2");
        assert_eq!(skipped.outcome, OperationActionOutcome::Completed);
        assert!(!editor_marker.exists());
        assert_eq!(
            git_run(&runner, &repo_dir, ["log", "-1", "--format=%s"]),
            "pick one"
        );

        // Reset and test cherry-pick abort (AC-063).
        git_run(&runner, &repo_dir, ["reset", "--hard", &pre_pick_head]);
        let cp_out_2 = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["cherry-pick", &sha1])
            .expect("start single cherry-pick");
        assert!(!cp_out_2.success);
        let aborted = abort_operation(
            &runner,
            &repo_dir,
            Some(RepositoryOperation::CherryPick),
            None,
        )
        .expect("abort cherry-pick");
        assert_eq!(aborted.outcome, OperationActionOutcome::Completed);
        assert_eq!(
            git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]),
            pre_pick_head
        );
    }

    #[test]
    fn integration_respects_index_lock_and_surfaces_hook_failure_without_retry() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo(&runner, &repo_dir);

        commit_file(&runner, &repo_dir, "shared.txt", "base\n", "base");
        git_run(&runner, &repo_dir, ["checkout", "-b", "topic"]);
        commit_file(&runner, &repo_dir, "shared.txt", "topic\n", "topic");
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        commit_file(&runner, &repo_dir, "shared.txt", "main\n", "main");

        let merge_out = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["merge", "topic"])
            .expect("start merge");
        assert!(!merge_out.success);
        fs::write(repo_dir.join("shared.txt"), "resolved\n").expect("resolve");
        git_run(&runner, &repo_dir, ["add", "shared.txt"]);

        // 1. index.lock returns IndexLocked and preserves lock file.
        let lock_path = repo_dir.join(".git/index.lock");
        fs::write(&lock_path, "locked").expect("write index.lock");
        let lock_err =
            continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Merge), None)
                .expect_err("index.lock must fail");
        assert!(matches!(
            lock_err.failure_class,
            FailureClass::IndexLocked { .. }
        ));
        assert!(lock_path.exists());
        fs::remove_file(&lock_path).expect("remove index.lock");

        // 2. Failing pre-commit hook runs exactly once (AC-093).
        let hooks_dir = repo_dir.join(".git/hooks");
        fs::create_dir_all(&hooks_dir).expect("create hooks dir");
        git_run(
            &runner,
            &repo_dir,
            ["config", "core.hooksPath", &hooks_dir.to_string_lossy()],
        );
        let hook_count = temp.path().join("hook-count");
        let hook_path = hooks_dir.join("pre-commit");
        let hook_script = format!(
            "#!/bin/sh\necho x >> '{}'\necho 'hook rejected commit' >&2\nexit 1\n",
            hook_count.display()
        );
        fs::write(&hook_path, hook_script).expect("write hook");
        let mut perms = fs::metadata(&hook_path).expect("stat hook").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&hook_path, perms).expect("chmod hook");

        let hook_err =
            continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Merge), None)
                .expect_err("failing hook must fail");
        assert!(hook_err.output.contains("hook rejected commit"));
        assert_eq!(hook_err.command.as_deref(), Some("git merge --continue"));
        assert_eq!(
            fs::read_to_string(&hook_count)
                .expect("read hook count")
                .lines()
                .count(),
            1,
            "failed continue must never be retried (AC-093)"
        );
    }

    #[test]
    fn integration_preserves_rebase_apply_untracked_error_and_reports_unapplied_autostash_notice() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let apply_repo = temp.path().join("apply-repo");
        init_repo(&runner, &apply_repo);

        // 1. `rebase --apply` advancing to a nonempty patch adding a file blocked by an
        // untracked file must return Git's real error instead of StoppedWithoutConflicts.
        commit_file(&runner, &apply_repo, "shared.txt", "base\n", "base");
        git_run(&runner, &apply_repo, ["checkout", "-b", "topic"]);
        commit_file(&runner, &apply_repo, "shared.txt", "topic\n", "patch 1");
        commit_file(&runner, &apply_repo, "added.txt", "from patch\n", "patch 2");

        git_run(&runner, &apply_repo, ["checkout", "main"]);
        commit_file(&runner, &apply_repo, "shared.txt", "main\n", "main change");

        git_run(&runner, &apply_repo, ["checkout", "topic"]);
        let rebase_apply = runner
            .run_git_output(
                &apply_repo,
                GitRunMode::Mutation,
                ["rebase", "--apply", "main"],
            )
            .expect("start rebase --apply");
        assert!(!rebase_apply.success);

        fs::write(apply_repo.join("shared.txt"), "resolved\n").expect("resolve patch 1");
        git_run(&runner, &apply_repo, ["add", "shared.txt"]);
        fs::write(apply_repo.join("added.txt"), "untracked blocker\n")
            .expect("create blocking untracked file");

        let err = continue_operation(
            &runner,
            &apply_repo,
            Some(RepositoryOperation::Rebase),
            None,
        )
        .expect_err("untracked collision must surface git error");
        assert!(
            err.output.contains("added.txt") || err.message.contains("added.txt"),
            "expected untracked collision message, got: {} / {}",
            err.message,
            err.output
        );

        // 2. Rebase `--autostash --continue` where autostash cannot reapply without conflicts
        // saves stash@{0} and must report notice on Completed.
        let stash_repo = temp.path().join("stash-repo");
        init_repo(&runner, &stash_repo);
        commit_file(&runner, &stash_repo, "shared.txt", "base\n", "base");
        git_run(&runner, &stash_repo, ["checkout", "-b", "topic"]);
        commit_file(&runner, &stash_repo, "shared.txt", "topic\n", "topic");
        git_run(&runner, &stash_repo, ["checkout", "main"]);
        commit_file(&runner, &stash_repo, "shared.txt", "main\n", "main");

        git_run(&runner, &stash_repo, ["checkout", "topic"]);
        fs::write(stash_repo.join("new-stashed.txt"), "precious\n").expect("write staged file");
        git_run(&runner, &stash_repo, ["add", "new-stashed.txt"]);

        let rebase_auto = runner
            .run_git_output(
                &stash_repo,
                GitRunMode::Mutation,
                ["rebase", "--autostash", "main"],
            )
            .expect("start rebase --autostash");
        assert!(!rebase_auto.success);

        fs::write(stash_repo.join("shared.txt"), "main+topic\n").expect("resolve rebase conflict");
        git_run(&runner, &stash_repo, ["add", "shared.txt"]);
        fs::write(stash_repo.join("new-stashed.txt"), "untracked collision\n")
            .expect("create untracked collision for autostash");

        let completed = continue_operation(
            &runner,
            &stash_repo,
            Some(RepositoryOperation::Rebase),
            None,
        )
        .expect("autostash continue completes");
        assert_eq!(completed.outcome, OperationActionOutcome::Completed);
        assert!(
            completed.notice.is_some(),
            "expected notice when unapplied autostash remains saved"
        );
    }
}
