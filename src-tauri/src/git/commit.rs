use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass};
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::git::status::{RepositoryOperation, detect_repository_operation_in_git_dir};

/// Reason why amending the last commit is currently unavailable (AC-099).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum AmendUnavailableReason {
    NoCommit,
    MergeInProgress,
    RebaseInProgress,
    CherryPickInProgress,
}

/// Context needed by the commit form when Amend is enabled (AC-097, AC-099, AC-100).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AmendContext {
    #[serde(rename_all = "camelCase")]
    Available {
        head_hash: String,
        summary: String,
        description: String,
        on_upstream: bool,
        upstream_name: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Unavailable { reason: AmendUnavailableReason },
}

/// Result of creating or amending a commit (AC-023, AC-098).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub hash: String,
    pub amended: bool,
}

/// Splits a raw commit message into summary (first line) and optional
/// description body, normalizing CRLF and stripping one blank separator line.
#[must_use]
pub(crate) fn split_commit_message(raw: &str) -> (String, String) {
    let normalized = raw.replace("\r\n", "\n");
    let trimmed = normalized.trim_end_matches(['\n', '\r']);
    let Some((first, rest)) = trimmed.split_once('\n') else {
        return (trimmed.to_owned(), String::new());
    };
    let body = rest.strip_prefix('\n').unwrap_or(rest);
    if body.trim().is_empty() {
        (first.to_owned(), String::new())
    } else {
        (first.to_owned(), body.to_owned())
    }
}

/// Builds the non-interactive `git commit` argument array without a shell or
/// stdin (D8), preserving repository hooks and signing configuration.
pub(crate) fn build_commit_args(
    summary: &str,
    description: &str,
    amend: bool,
) -> Result<Vec<String>, CommandError> {
    let trimmed_summary = summary.trim();
    if trimmed_summary.is_empty() {
        return Err(CommandError::internal("Commit summary cannot be empty."));
    }

    let mut args = vec!["commit".to_owned()];
    if amend {
        args.push("--amend".to_owned());
    }
    args.push("-m".to_owned());
    args.push(trimmed_summary.to_owned());

    let trimmed_description = description.trim_end();
    if !trimmed_description.trim().is_empty() {
        args.push("-m".to_owned());
        args.push(trimmed_description.to_owned());
    }

    Ok(args)
}

fn resolve_git_dir(runner: &ProcessRunner, repo_path: &Path) -> Result<PathBuf, CommandError> {
    let output = runner.run_git(repo_path, GitRunMode::Read, ["rev-parse", "--git-dir"])?;
    let trimmed = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
    if trimmed.is_empty() {
        return Err(CommandError::internal(
            "Git returned an empty path for `rev-parse --git-dir`.",
        ));
    }
    let raw = Path::new(OsStr::from_bytes(trimmed));
    if raw.is_absolute() {
        Ok(raw.to_path_buf())
    } else {
        Ok(repo_path.join(raw))
    }
}

fn detect_amend_unavailability(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Option<AmendUnavailableReason>, CommandError> {
    let git_dir = resolve_git_dir(runner, repo_path)?;
    Ok(match detect_repository_operation_in_git_dir(&git_dir) {
        RepositoryOperation::None => None,
        RepositoryOperation::Merge => Some(AmendUnavailableReason::MergeInProgress),
        RepositoryOperation::Rebase => Some(AmendUnavailableReason::RebaseInProgress),
        RepositoryOperation::CherryPick => Some(AmendUnavailableReason::CherryPickInProgress),
    })
}

fn probe_head_commit(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Option<String>, CommandError> {
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    )?;
    if output.success {
        let hash = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if hash.is_empty() {
            return Err(CommandError::internal(
                "Git returned an empty hash for `HEAD^{commit}`.",
            ));
        }
        return Ok(Some(hash));
    }
    if output.exit_code == Some(1) {
        return Ok(None);
    }
    Err(CommandError::from_git_failure(
        output.command,
        output.exit_code,
        &output.stdout,
        &output.stderr,
        FailureClass::Other,
    ))
}

fn check_head_on_upstream(
    runner: &ProcessRunner,
    repo_path: &Path,
    head_hash: &str,
) -> Result<(bool, Option<String>), CommandError> {
    let symref = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["symbolic-ref", "--quiet", "HEAD"],
    )?;
    if !symref.success {
        if symref.exit_code == Some(1) {
            return Ok((false, None));
        }
        return Err(CommandError::from_git_failure(
            symref.command,
            symref.exit_code,
            &symref.stdout,
            &symref.stderr,
            FailureClass::Other,
        ));
    }

    let upstream_commit = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--verify", "--quiet", "@{upstream}^{commit}"],
    )?;
    if !upstream_commit.success {
        // Git exits 128 when the branch has no upstream configured or its remote-tracking ref is absent.
        if matches!(upstream_commit.exit_code, Some(1 | 128)) {
            return Ok((false, None));
        }
        return Err(CommandError::from_git_failure(
            upstream_commit.command,
            upstream_commit.exit_code,
            &upstream_commit.stdout,
            &upstream_commit.stderr,
            FailureClass::Other,
        ));
    }

    let upstream_name_out = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--abbrev-ref", "--quiet", "@{upstream}"],
    )?;
    let upstream_name_trimmed = String::from_utf8_lossy(&upstream_name_out.stdout)
        .trim()
        .to_owned();
    let upstream_name = (!upstream_name_trimmed.is_empty()).then_some(upstream_name_trimmed);

    let ancestor = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["merge-base", "--is-ancestor", head_hash, "@{upstream}"],
    )?;
    if ancestor.success {
        Ok((true, upstream_name))
    } else if ancestor.exit_code == Some(1) {
        Ok((false, upstream_name))
    } else {
        Err(CommandError::from_git_failure(
            ancestor.command,
            ancestor.exit_code,
            &ancestor.stdout,
            &ancestor.stderr,
            FailureClass::Other,
        ))
    }
}

/// Reads whether amending is currently available, along with `HEAD`'s message
/// and whether `HEAD` is already contained in the current branch's upstream
/// (AC-097, AC-099, AC-100).
pub(crate) fn read_amend_context(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<AmendContext, CommandError> {
    if let Some(reason) = detect_amend_unavailability(runner, repo_path)? {
        return Ok(AmendContext::Unavailable { reason });
    }

    let Some(head_hash) = probe_head_commit(runner, repo_path)? else {
        return Ok(AmendContext::Unavailable {
            reason: AmendUnavailableReason::NoCommit,
        });
    };

    let message_out = runner.run_git(
        repo_path,
        GitRunMode::Read,
        [
            "show",
            "--no-show-signature",
            "--no-patch",
            "--encoding=UTF-8",
            "--format=tformat:%H%x00%B",
            "HEAD",
            "--",
        ],
    )?;
    let nul_pos = message_out
        .stdout
        .iter()
        .position(|&byte| byte == b'\0')
        .ok_or_else(|| CommandError::internal("Git returned an incomplete HEAD commit record."))?;
    let resolved_hash_bytes = &message_out.stdout[..nul_pos];
    let raw_message_bytes = &message_out.stdout[nul_pos + 1..];
    let resolved_hash = String::from_utf8_lossy(resolved_hash_bytes)
        .trim()
        .to_owned();
    let effective_head_hash = if resolved_hash.is_empty() {
        head_hash
    } else {
        resolved_hash
    };
    let raw_message = String::from_utf8_lossy(raw_message_bytes);
    let (summary, description) = split_commit_message(&raw_message);
    let (on_upstream, upstream_name) =
        check_head_on_upstream(runner, repo_path, &effective_head_hash)?;

    Ok(AmendContext::Available {
        head_hash: effective_head_hash,
        summary,
        description,
        on_upstream,
        upstream_name,
    })
}

fn unavailability_message(reason: AmendUnavailableReason) -> &'static str {
    match reason {
        AmendUnavailableReason::NoCommit => {
            "Cannot amend because the repository has no commits yet."
        }
        AmendUnavailableReason::MergeInProgress => "Cannot amend while a merge is in progress.",
        AmendUnavailableReason::RebaseInProgress => "Cannot amend while a rebase is in progress.",
        AmendUnavailableReason::CherryPickInProgress => {
            "Cannot amend while a cherry-pick is in progress."
        }
    }
}

/// Creates a new commit or amends `HEAD` via `git commit` with hooks and signing
/// behaving as in the terminal (AC-023, AC-025, AC-098, AC-099). Never retries
/// on failure (AC-093).
pub(crate) fn run_commit(
    runner: &ProcessRunner,
    repo_path: &Path,
    summary: &str,
    description: &str,
    amend: bool,
    expected_head_hash: Option<&str>,
) -> Result<CommitResult, CommandError> {
    let args = build_commit_args(summary, description, amend)?;

    if amend {
        let Some(expected_head) = expected_head_hash else {
            return Err(CommandError::internal(
                "Cannot amend without the reviewed HEAD commit hash.",
            ));
        };
        if let Some(reason) = detect_amend_unavailability(runner, repo_path)? {
            return Err(CommandError::internal(unavailability_message(reason)));
        }
        let Some(current_head) = probe_head_commit(runner, repo_path)? else {
            return Err(CommandError::internal(unavailability_message(
                AmendUnavailableReason::NoCommit,
            )));
        };
        if current_head != expected_head {
            return Err(CommandError::internal(
                "HEAD changed since Amend was turned on. Turn Amend off and back on to review the new commit.",
            ));
        }
    }

    if let Err(mut err) = runner.run_git(repo_path, GitRunMode::Mutation, &args) {
        if matches!(err.failure_class, FailureClass::Other) && !err.output.is_empty() {
            let base = if amend {
                "Git could not amend the commit"
            } else {
                "Git could not create the commit"
            };
            err.message = match err.exit_code {
                Some(code) => format!("{base} (exit code {code})."),
                None => format!("{base}."),
            };
        }
        return Err(err);
    }

    let rev = runner.run_git(repo_path, GitRunMode::Read, ["rev-parse", "HEAD"])?;
    let hash = String::from_utf8_lossy(&rev.stdout).trim().to_owned();
    if hash.is_empty() {
        return Err(CommandError::internal(
            "Git returned an empty hash for `HEAD` after commit.",
        ));
    }

    Ok(CommitResult {
        hash,
        amended: amend,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::fs::{self, File};
    use std::io::Write;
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

    fn commit_file(
        runner: &ProcessRunner,
        dir: &Path,
        rel: &str,
        content: &str,
        message: &str,
    ) -> String {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&path, content).expect("write file");
        git_run(runner, dir, ["add", rel]);
        git_run(runner, dir, ["commit", "-m", message]);
        git_run(runner, dir, ["rev-parse", "HEAD"])
    }

    fn install_hook(runner: &ProcessRunner, dir: &Path, name: &str, body: &str) {
        let hooks_dir = dir.join(".git").join("hooks");
        fs::create_dir_all(&hooks_dir).expect("create hooks dir");
        git_run(
            runner,
            dir,
            ["config", "core.hooksPath", &hooks_dir.to_string_lossy()],
        );
        let hook_path = hooks_dir.join(name);
        let mut file = File::create(&hook_path).expect("create hook");
        file.write_all(body.as_bytes()).expect("write hook");
        let mut perms = fs::metadata(&hook_path).expect("stat hook").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&hook_path, perms).expect("chmod hook");
    }

    #[test]
    fn splits_commit_messages_into_summary_and_optional_description() {
        assert_eq!(
            split_commit_message("feat: add commit form\n"),
            ("feat: add commit form".to_owned(), String::new())
        );
        assert_eq!(
            split_commit_message("feat: title\n\nline 1\n  indented line 2\n\n"),
            (
                "feat: title".to_owned(),
                "line 1\n  indented line 2".to_owned()
            )
        );
        assert_eq!(
            split_commit_message("feat: title\r\n\r\nbody line\r\n"),
            ("feat: title".to_owned(), "body line".to_owned())
        );
        assert_eq!(
            split_commit_message("feat: title\nbody without blank line\n"),
            (
                "feat: title".to_owned(),
                "body without blank line".to_owned()
            )
        );
        assert_eq!(
            split_commit_message("feat: title\n\n   \n"),
            ("feat: title".to_owned(), String::new())
        );
    }

    #[test]
    fn builds_commit_args_without_skipping_hooks_or_signing() {
        assert!(build_commit_args("   \n ", "", false).is_err());
        assert_eq!(
            build_commit_args("  feat: summary  ", "", false).expect("args"),
            vec!["commit", "-m", "feat: summary"]
        );
        assert_eq!(
            build_commit_args("feat: summary", "  keep leading indent\nline 2  \n", true)
                .expect("amend args"),
            vec![
                "commit",
                "--amend",
                "-m",
                "feat: summary",
                "-m",
                "  keep leading indent\nline 2"
            ]
        );
    }

    #[test]
    fn integration_commits_staged_changes_on_unborn_and_existing_repos() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);

        // Initial commit on unborn repository (AC-023).
        fs::write(repo.join("staged.txt"), "one\n").expect("write staged");
        fs::write(repo.join("unstaged.txt"), "two\n").expect("write unstaged");
        git_run(&runner, &repo, ["add", "staged.txt"]);

        let first = run_commit(
            &runner,
            &repo,
            "initial commit",
            "body line 1\nbody line 2",
            false,
            None,
        )
        .expect("initial commit succeeds");
        assert!(!first.amended);
        assert_eq!(first.hash, git_run(&runner, &repo, ["rev-parse", "HEAD"]));
        let msg = git_run(&runner, &repo, ["show", "-s", "--format=%B", "HEAD"]);
        assert_eq!(msg, "initial commit\n\nbody line 1\nbody line 2");

        // Unstaged file remains untracked; staged change commits cleanly on top.
        let status = git_run(&runner, &repo, ["status", "--porcelain"]);
        assert_eq!(status, "?? unstaged.txt");

        fs::write(repo.join("staged.txt"), "updated\n").expect("update staged");
        git_run(&runner, &repo, ["add", "staged.txt"]);
        let second = run_commit(&runner, &repo, "update staged", "", false, None)
            .expect("second commit succeeds");
        assert_ne!(second.hash, first.hash);
        assert_eq!(git_run(&runner, &repo, ["rev-parse", "HEAD^"]), first.hash);
    }

    #[test]
    fn integration_failing_pre_commit_hook_preserves_head_index_and_runs_once() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        let base_hash = commit_file(&runner, &repo, "file.txt", "v1\n", "base");

        fs::write(repo.join("file.txt"), "v2\n").expect("write v2");
        git_run(&runner, &repo, ["add", "file.txt"]);
        let index_before = git_run(&runner, &repo, ["diff", "--cached"]);

        let counter = temp.path().join("hook-count");
        install_hook(
            &runner,
            &repo,
            "pre-commit",
            &format!(
                "#!/bin/sh\necho 1 >> '{}'\necho 'hook stdout: lint failed'\necho 'hook stderr: check failed' >&2\nexit 1\n",
                counter.display()
            ),
        );

        let missing_expected_err = run_commit(&runner, &repo, "missing target", "", true, None)
            .expect_err("amend without expected_head_hash must fail");
        assert!(missing_expected_err.message.contains("reviewed HEAD"));

        let err = run_commit(
            &runner,
            &repo,
            "should fail",
            "kept description",
            false,
            None,
        )
        .expect_err("hook failure must fail commit");
        assert_eq!(err.failure_class, FailureClass::Other);
        assert!(err.output.contains("hook stdout: lint failed"));
        assert!(err.output.contains("hook stderr: check failed"));
        assert_eq!(git_run(&runner, &repo, ["rev-parse", "HEAD"]), base_hash);
        assert_eq!(git_run(&runner, &repo, ["diff", "--cached"]), index_before);
        assert_eq!(
            fs::read_to_string(&counter)
                .expect("read counter")
                .lines()
                .count(),
            1
        );
    }

    #[test]
    fn integration_failing_signing_preserves_head_and_index_and_reports_output() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);
        let base_hash = commit_file(&runner, &repo, "file.txt", "v1\n", "base");

        let fake_gpg = temp.path().join("fake-gpg");
        fs::write(
            &fake_gpg,
            "#!/bin/sh\necho 'gpg: signing failed: No secret key' >&2\nexit 2\n",
        )
        .expect("write fake gpg");
        let mut perms = fs::metadata(&fake_gpg).expect("stat gpg").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&fake_gpg, perms).expect("chmod gpg");

        git_run(&runner, &repo, ["config", "gpg.format", "openpgp"]);
        git_run(
            &runner,
            &repo,
            ["config", "gpg.program", &fake_gpg.to_string_lossy()],
        );
        git_run(&runner, &repo, ["config", "commit.gpgsign", "true"]);
        git_run(&runner, &repo, ["config", "user.signingkey", "DEADBEEF"]);

        fs::write(repo.join("file.txt"), "v2\n").expect("write v2");
        git_run(&runner, &repo, ["add", "file.txt"]);
        let index_before = git_run(&runner, &repo, ["diff", "--cached"]);

        let missing_expected_err = run_commit(&runner, &repo, "missing target", "", true, None)
            .expect_err("amend without expected_head_hash must fail");
        assert!(missing_expected_err.message.contains("reviewed HEAD"));

        let err = run_commit(&runner, &repo, "signed commit", "", false, None)
            .expect_err("signing failure must fail commit");
        assert!(err.output.contains("signing failed"));
        assert_eq!(git_run(&runner, &repo, ["rev-parse", "HEAD"]), base_hash);
        assert_eq!(git_run(&runner, &repo, ["diff", "--cached"]), index_before);
    }

    #[test]
    fn integration_amend_with_and_without_staged_changes_keeps_parents_and_hook_safety() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);

        // 1. Root commit amend without staged changes keeps 0 parents.
        let root_hash = commit_file(&runner, &repo, "a.txt", "a1\n", "root msg");
        let amended_root = run_commit(
            &runner,
            &repo,
            "root updated",
            "root body",
            true,
            Some(&root_hash),
        )
        .expect("amend root commit");
        assert!(amended_root.amended);
        assert_ne!(amended_root.hash, root_hash);
        assert_eq!(
            git_run(&runner, &repo, ["show", "-s", "--format=%P", "HEAD"]),
            ""
        );

        // 2. Second commit amend with staged changes keeps parent = amended_root.hash.
        let second_hash = commit_file(&runner, &repo, "b.txt", "b1\n", "second msg");

        fs::write(repo.join("b.txt"), "b2\n").expect("update b.txt");
        git_run(&runner, &repo, ["add", "b.txt"]);
        let amended_second = run_commit(
            &runner,
            &repo,
            "second updated",
            "",
            true,
            Some(&second_hash),
        )
        .expect("amend second commit");
        assert_ne!(amended_second.hash, second_hash);
        assert_eq!(
            git_run(&runner, &repo, ["show", "-s", "--format=%P", "HEAD"]),
            amended_root.hash
        );
        assert_eq!(git_run(&runner, &repo, ["show", "HEAD:b.txt"]), "b2");

        // 3. Merge commit amend keeps both parents.
        git_run(
            &runner,
            &repo,
            ["switch", "-c", "topic", &amended_root.hash],
        );
        let topic_hash = commit_file(&runner, &repo, "topic.txt", "topic\n", "topic commit");
        git_run(&runner, &repo, ["switch", "main"]);
        git_run(
            &runner,
            &repo,
            ["merge", "--no-ff", "-m", "merge topic", "topic"],
        );
        let merge_hash = git_run(&runner, &repo, ["rev-parse", "HEAD"]);
        let amended_merge = run_commit(
            &runner,
            &repo,
            "merge topic updated",
            "",
            true,
            Some(&merge_hash),
        )
        .expect("amend merge commit");
        assert_ne!(amended_merge.hash, merge_hash);
        assert_eq!(
            git_run(&runner, &repo, ["show", "-s", "--format=%P", "HEAD"]),
            format!("{} {topic_hash}", amended_second.hash)
        );

        // 4. Failing hook during amend leaves HEAD commit hash, message, and staged changes untouched.
        fs::write(repo.join("b.txt"), "b3\n").expect("write b3");
        git_run(&runner, &repo, ["add", "b.txt"]);
        let index_before = git_run(&runner, &repo, ["diff", "--cached"]);
        install_hook(
            &runner,
            &repo,
            "pre-commit",
            "#!/bin/sh\necho 'amend blocked by hook' >&2\nexit 1\n",
        );
        let missing_expected_err = run_commit(&runner, &repo, "missing target", "", true, None)
            .expect_err("amend without expected_head_hash must fail");
        assert!(missing_expected_err.message.contains("reviewed HEAD"));

        let err = run_commit(
            &runner,
            &repo,
            "should not replace",
            "",
            true,
            Some(&amended_merge.hash),
        )
        .expect_err("failing hook must abort amend");
        assert!(err.output.contains("amend blocked by hook"));
        assert_eq!(
            git_run(&runner, &repo, ["rev-parse", "HEAD"]),
            amended_merge.hash
        );
        assert_eq!(
            git_run(&runner, &repo, ["show", "-s", "--format=%B", "HEAD"]),
            "merge topic updated"
        );
        assert_eq!(git_run(&runner, &repo, ["diff", "--cached"]), index_before);
    }

    #[test]
    fn integration_amend_rejects_mismatched_expected_head_hash() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);

        let first_hash = commit_file(&runner, &repo, "a.txt", "a1\n", "first");
        let second_hash = commit_file(&runner, &repo, "a.txt", "a2\n", "second");
        let missing_expected_err = run_commit(&runner, &repo, "missing target", "", true, None)
            .expect_err("amend without expected_head_hash must fail");
        assert!(missing_expected_err.message.contains("reviewed HEAD"));

        let err = run_commit(&runner, &repo, "stale target", "", true, Some(&first_hash))
            .expect_err("mismatched HEAD must fail amend");
        assert!(err.message.contains("HEAD changed"));
        assert_eq!(git_run(&runner, &repo, ["rev-parse", "HEAD"]), second_hash);
    }

    #[test]
    fn integration_amend_context_detects_unavailable_states() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        init_repo(&runner, &repo);

        // Unborn repo -> Unavailable(NoCommit).
        assert_eq!(
            read_amend_context(&runner, &repo).expect("unborn context"),
            AmendContext::Unavailable {
                reason: AmendUnavailableReason::NoCommit
            }
        );

        let first_hash = commit_file(&runner, &repo, "a.txt", "one\n", "base");
        git_run(&runner, &repo, ["switch", "-c", "topic", &first_hash]);
        let topic_hash = commit_file(&runner, &repo, "a.txt", "topic\n", "topic");
        git_run(&runner, &repo, ["switch", "main"]);
        commit_file(&runner, &repo, "a.txt", "main\n", "main");

        // Merge conflict -> Unavailable(MergeInProgress).
        let merge_out = runner
            .run_git_output(&repo, GitRunMode::Mutation, ["merge", "topic"])
            .expect("merge conflict");
        assert!(!merge_out.success);
        assert_eq!(
            read_amend_context(&runner, &repo).expect("merge in progress"),
            AmendContext::Unavailable {
                reason: AmendUnavailableReason::MergeInProgress
            }
        );
        git_run(&runner, &repo, ["merge", "--abort"]);

        // Cherry-pick conflict -> Unavailable(CherryPickInProgress).
        let cp_out = runner
            .run_git_output(&repo, GitRunMode::Mutation, ["cherry-pick", &topic_hash])
            .expect("cherry-pick conflict");
        assert!(!cp_out.success);
        assert_eq!(
            read_amend_context(&runner, &repo).expect("cherry-pick in progress"),
            AmendContext::Unavailable {
                reason: AmendUnavailableReason::CherryPickInProgress
            }
        );
        git_run(&runner, &repo, ["cherry-pick", "--abort"]);

        // Rebase conflict -> Unavailable(RebaseInProgress).
        git_run(&runner, &repo, ["switch", "topic"]);
        let rebase_out = runner
            .run_git_output(&repo, GitRunMode::Mutation, ["rebase", "main"])
            .expect("rebase conflict");
        assert!(!rebase_out.success);
        assert_eq!(
            read_amend_context(&runner, &repo).expect("rebase in progress"),
            AmendContext::Unavailable {
                reason: AmendUnavailableReason::RebaseInProgress
            }
        );
        git_run(&runner, &repo, ["rebase", "--abort"]);
    }

    #[test]
    fn integration_amend_context_checks_upstream_containment() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let bare_remote = temp.path().join("remote.git");
        let repo = temp.path().join("repo");

        fs::create_dir_all(&bare_remote).expect("create remote");
        git_run(&runner, &bare_remote, ["init", "--bare", "-b", "main"]);
        init_repo(&runner, &repo);
        git_run(
            &runner,
            &repo,
            ["remote", "add", "origin", &bare_remote.to_string_lossy()],
        );

        // Local commit without upstream -> Available, on_upstream: false.
        let first_hash = commit_file(
            &runner,
            &repo,
            "a.txt",
            "one\n",
            "feat: initial\n\ninitial body",
        );
        assert_eq!(
            read_amend_context(&runner, &repo).expect("no-upstream context"),
            AmendContext::Available {
                head_hash: first_hash.clone(),
                summary: "feat: initial".to_owned(),
                description: "initial body".to_owned(),
                on_upstream: false,
                upstream_name: None,
            }
        );

        // Push to origin/main -> on_upstream: true.
        git_run(&runner, &repo, ["push", "-u", "origin", "main"]);
        assert_eq!(
            read_amend_context(&runner, &repo).expect("pushed context"),
            AmendContext::Available {
                head_hash: first_hash.clone(),
                summary: "feat: initial".to_owned(),
                description: "initial body".to_owned(),
                on_upstream: true,
                upstream_name: Some("origin/main".to_owned()),
            }
        );

        // Local unpushed commit ahead of origin/main -> on_upstream: false.
        let second_hash = commit_file(&runner, &repo, "a.txt", "two\n", "feat: local only");
        assert_eq!(
            read_amend_context(&runner, &repo).expect("ahead context"),
            AmendContext::Available {
                head_hash: second_hash,
                summary: "feat: local only".to_owned(),
                description: String::new(),
                on_upstream: false,
                upstream_name: Some("origin/main".to_owned()),
            }
        );

        // Detached HEAD -> on_upstream: false even if pointing at pushed commit.
        git_run(&runner, &repo, ["checkout", "--detach", &first_hash]);
        assert_eq!(
            read_amend_context(&runner, &repo).expect("detached context"),
            AmendContext::Available {
                head_hash: first_hash.clone(),
                summary: "feat: initial".to_owned(),
                description: "initial body".to_owned(),
                on_upstream: false,
                upstream_name: None,
            }
        );

        // Reset local main behind origin/main -> HEAD is an ancestor of upstream -> on_upstream: true.
        git_run(&runner, &repo, ["checkout", "main"]);
        git_run(&runner, &repo, ["reset", "--hard", &first_hash]);
        let repo_two = temp.path().join("repo-two");
        git_run(
            &runner,
            temp.path(),
            [
                "clone",
                &bare_remote.to_string_lossy(),
                &repo_two.to_string_lossy(),
            ],
        );
        init_repo(&runner, &repo_two);
        commit_file(&runner, &repo_two, "other.txt", "x\n", "remote advance");
        git_run(&runner, &repo_two, ["push", "origin", "main"]);
        git_run(&runner, &repo, ["fetch", "origin"]);
        assert_eq!(
            read_amend_context(&runner, &repo).expect("behind upstream context"),
            AmendContext::Available {
                head_hash: first_hash,
                summary: "feat: initial".to_owned(),
                description: "initial body".to_owned(),
                on_upstream: true,
                upstream_name: Some("origin/main".to_owned()),
            }
        );
    }
}
