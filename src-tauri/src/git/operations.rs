use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass};
use crate::git::runner::{GitRunMode, ProcessOutput, ProcessRunner};
use crate::git::status::{RepositoryOperation, WorkingCopyStatus, read_working_copy_status};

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

fn classify_step_outcome(
    runner: &ProcessRunner,
    repo_path: &Path,
    started_operation: RepositoryOperation,
    output: ProcessOutput,
) -> Result<OperationActionResult, CommandError> {
    if output.success {
        let after = read_working_copy_status(runner, repo_path)?;
        let conflict_count = count_conflicts(&after);
        let outcome = if after.operation == RepositoryOperation::None {
            OperationActionOutcome::Completed
        } else if conflict_count > 0 {
            OperationActionOutcome::StoppedWithConflicts {
                operation: after.operation,
                conflict_count,
            }
        } else {
            OperationActionOutcome::StoppedWithoutConflicts {
                operation: after.operation,
                can_skip_operation: after.can_skip_operation,
            }
        };
        return Ok(OperationActionResult {
            operation: started_operation,
            command: output.command,
            outcome,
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

/// Continues an active merge, rebase, or cherry-pick once all conflicts are
/// resolved, preserving git's prepared commit message and suppressing editors
/// (AC-078, AC-079, AC-093, D8).
pub(crate) fn continue_operation(
    runner: &ProcessRunner,
    repo_path: &Path,
    expected_operation: Option<RepositoryOperation>,
) -> Result<OperationActionResult, CommandError> {
    let status = read_working_copy_status(runner, repo_path)?;
    let operation = validate_active_operation(&status, expected_operation, "continue")?;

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

    let output = runner.run_git_output(repo_path, GitRunMode::Mutation, args)?;
    classify_step_outcome(runner, repo_path, operation, output)
}

/// Skips the current empty commit in an active rebase or cherry-pick
/// (AC-092, AC-079, AC-093).
pub(crate) fn skip_operation(
    runner: &ProcessRunner,
    repo_path: &Path,
    expected_operation: Option<RepositoryOperation>,
) -> Result<OperationActionResult, CommandError> {
    let status = read_working_copy_status(runner, repo_path)?;
    let operation = validate_active_operation(&status, expected_operation, "skip")?;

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
            "Cannot skip {} because changes remain to commit or conflicts are unresolved.",
            format_operation_label(operation)
        )));
    }

    let output = runner.run_git_output(repo_path, GitRunMode::Mutation, args)?;
    classify_step_outcome(runner, repo_path, operation, output)
}

/// Aborts an active merge, rebase, or cherry-pick, restoring the repository to
/// its state before the operation (AC-063, AC-093).
pub(crate) fn abort_operation(
    runner: &ProcessRunner,
    repo_path: &Path,
    expected_operation: Option<RepositoryOperation>,
) -> Result<OperationActionResult, CommandError> {
    let status = read_working_copy_status(runner, repo_path)?;
    let operation = validate_active_operation(&status, expected_operation, "abort")?;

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

        // Cannot continue while conflicts remain.
        let blocked = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Merge))
            .expect_err("must refuse continue with conflicts");
        assert!(blocked.message.contains("conflicted"));

        // Abort restores pre-merge HEAD and working tree (AC-063).
        let aborted = abort_operation(&runner, &repo_dir, Some(RepositoryOperation::Merge))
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

        let continued = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Merge))
            .expect("continue merge");
        assert_eq!(continued.operation, RepositoryOperation::Merge);
        assert_eq!(continued.command, "git merge --continue");
        assert_eq!(continued.outcome, OperationActionOutcome::Completed);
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
            continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase))
                .expect("continue to second stop");
        assert_eq!(first_continue.operation, RepositoryOperation::Rebase);
        assert_eq!(
            first_continue.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::Rebase,
                conflict_count: 1,
            }
        );

        let mid_status = read_working_copy_status(&runner, &repo_dir).expect("mid status");
        assert_eq!(mid_status.operation, RepositoryOperation::Rebase);
        assert!(
            mid_status
                .entries
                .iter()
                .any(|entry| entry.path == "b.txt" && entry.conflicted)
        );

        // Resolve second commit with empty resolution -> skip is offered and completes (AC-092).
        fs::write(repo_dir.join("b.txt"), "main b\n").expect("resolve b to main");
        git_run(&runner, &repo_dir, ["add", "b.txt"]);
        let ready_to_skip = read_working_copy_status(&runner, &repo_dir).expect("ready to skip");
        assert!(ready_to_skip.can_skip_operation);

        let skipped = skip_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase))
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
    fn integration_rebase_continue_completion_and_abort() {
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
        let _ = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase))
            .expect("continue to second stop");

        let aborted = abort_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase))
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

        // Full rebase --continue to completion preserving commit messages (AC-078).
        let rebase_out_2 = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["rebase", "main"])
            .expect("start rebase 2");
        assert!(!rebase_out_2.success);
        fs::write(repo_dir.join("a.txt"), "resolved a\n").expect("resolve a");
        git_run(&runner, &repo_dir, ["add", "a.txt"]);
        let _ = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase))
            .expect("continue to second stop 2");
        fs::write(repo_dir.join("b.txt"), "resolved b\n").expect("resolve b");
        git_run(&runner, &repo_dir, ["add", "b.txt"]);
        let done = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Rebase))
            .expect("complete rebase");
        assert_eq!(done.outcome, OperationActionOutcome::Completed);
        assert!(!editor_marker.exists());
        assert_eq!(
            git_run(&runner, &repo_dir, ["log", "-2", "--format=%s"])
                .lines()
                .collect::<Vec<_>>(),
            vec!["second topic commit", "first topic commit"]
        );
    }

    #[test]
    fn integration_cherry_pick_continue_second_stop_skip_and_abort() {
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
        commit_file(&runner, &repo_dir, "b.txt", "main b\n", "main b");
        let pre_pick_head = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        let editor_marker = temp.path().join("editor-ran");
        install_editor_trap(&runner, &repo_dir, &editor_marker);

        // Multi-commit cherry-pick: first commit resolved empty -> Skip -> lands on second conflict!
        let cp_out = runner
            .run_git_output(
                &repo_dir,
                GitRunMode::Mutation,
                ["cherry-pick", &sha1, &sha2],
            )
            .expect("start cherry-pick");
        assert!(!cp_out.success);

        fs::write(repo_dir.join("a.txt"), "main a\n").expect("resolve a empty");
        git_run(&runner, &repo_dir, ["add", "a.txt"]);
        let first_status = read_working_copy_status(&runner, &repo_dir).expect("cp first status");
        assert_eq!(first_status.operation, RepositoryOperation::CherryPick);
        assert!(first_status.can_skip_operation);

        let skip_to_second =
            skip_operation(&runner, &repo_dir, Some(RepositoryOperation::CherryPick))
                .expect("skip first commit to second stop");
        assert_eq!(
            skip_to_second.outcome,
            OperationActionOutcome::StoppedWithConflicts {
                operation: RepositoryOperation::CherryPick,
                conflict_count: 1,
            }
        );

        // Resolve second commit with changes and continue to completion (AC-078).
        fs::write(repo_dir.join("b.txt"), "resolved b\n").expect("resolve b");
        git_run(&runner, &repo_dir, ["add", "b.txt"]);
        assert!(
            !read_working_copy_status(&runner, &repo_dir)
                .expect("non-empty cp")
                .can_skip_operation
        );

        let completed =
            continue_operation(&runner, &repo_dir, Some(RepositoryOperation::CherryPick))
                .expect("complete cherry-pick");
        assert_eq!(completed.outcome, OperationActionOutcome::Completed);
        assert!(!editor_marker.exists());
        assert_eq!(
            git_run(&runner, &repo_dir, ["log", "-1", "--format=%s"]),
            "pick two"
        );

        // Reset and test cherry-pick abort (AC-063).
        git_run(&runner, &repo_dir, ["reset", "--hard", &pre_pick_head]);
        let cp_out_2 = runner
            .run_git_output(&repo_dir, GitRunMode::Mutation, ["cherry-pick", &sha1])
            .expect("start single cherry-pick");
        assert!(!cp_out_2.success);
        let aborted = abort_operation(&runner, &repo_dir, Some(RepositoryOperation::CherryPick))
            .expect("abort cherry-pick");
        assert_eq!(aborted.outcome, OperationActionOutcome::Completed);
        assert_eq!(
            git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]),
            pre_pick_head
        );
        assert_eq!(
            fs::read_to_string(repo_dir.join("a.txt")).expect("read a"),
            "main a\n"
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
        let lock_err = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Merge))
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

        let hook_err = continue_operation(&runner, &repo_dir, Some(RepositoryOperation::Merge))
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
}
