use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::runner::{CancellableGitOutcome, GitRunMode, ProcessCancelToken, ProcessRunner};

pub(crate) const FETCH_ALL_PRUNE_ARGS: [&str; 3] = ["fetch", "--all", "--prune"];

/// Result returned when a manual fetch completes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FetchResult {
    pub command: String,
}

/// Fetches every configured remote and prunes deleted remote-tracking refs
/// without touching any local branch (AC-038, AC-046).
pub(crate) fn run_fetch(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<FetchResult, CommandError> {
    let output = runner.run_git(repo_path, GitRunMode::Mutation, FETCH_ALL_PRUNE_ARGS)?;
    Ok(FetchResult {
        command: output.command,
    })
}

/// Runs a cancellable `git fetch --all --prune` for background automatic fetch
/// (AC-039, AC-040, AC-080).
pub(crate) fn run_cancellable_fetch(
    runner: &ProcessRunner,
    repo_path: &Path,
    cancel: &Arc<ProcessCancelToken>,
) -> CancellableGitOutcome {
    runner.run_git_cancellable(
        repo_path,
        GitRunMode::Mutation,
        FETCH_ALL_PRUNE_ARGS,
        cancel,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::fs;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};
    use tempfile::TempDir;

    fn real_git_runner() -> ProcessRunner {
        let env = ShellEnv::detect();
        assert!(env.executable(ExecutableKind::Git).is_some());
        ProcessRunner::new(Arc::new(env))
    }

    fn git_commit(runner: &ProcessRunner, dir: &Path, file: &str, contents: &str, msg: &str) {
        fs::write(dir.join(file), contents).expect("write file");
        runner
            .run_git(dir, GitRunMode::Mutation, ["add", file])
            .expect("git add");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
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
                    msg,
                ],
            )
            .expect("git commit");
    }

    fn init_repo_with_main(runner: &ProcessRunner, dir: &Path) {
        fs::create_dir_all(dir).expect("create repo dir");
        runner
            .run_git(dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        git_commit(runner, dir, "README.md", "hello\n", "initial");
    }

    fn init_bare_remote(runner: &ProcessRunner, dir: &Path) {
        fs::create_dir_all(dir).expect("create bare dir");
        runner
            .run_git(dir, GitRunMode::Mutation, ["init", "--bare", "-b", "main"])
            .expect("git init --bare");
    }

    fn list_refs(runner: &ProcessRunner, dir: &Path, prefix: &str) -> Vec<String> {
        let out = runner
            .run_git(
                dir,
                GitRunMode::Read,
                ["for-each-ref", "--format=%(refname:short)", prefix],
            )
            .expect("for-each-ref");
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect()
    }

    fn setup_remote_seed(
        runner: &ProcessRunner,
        bare: &Path,
        seed: &Path,
        remote_name: &str,
        branch_name: &str,
        file_name: &str,
    ) {
        init_bare_remote(runner, bare);
        init_repo_with_main(runner, seed);
        runner
            .run_git(
                seed,
                GitRunMode::Mutation,
                ["remote", "add", remote_name, &bare.to_string_lossy()],
            )
            .expect("add remote");
        runner
            .run_git(
                seed,
                GitRunMode::Mutation,
                ["push", "-u", remote_name, "main"],
            )
            .expect("push main");
        runner
            .run_git(seed, GitRunMode::Mutation, ["checkout", "-b", branch_name])
            .expect("checkout branch");
        git_commit(runner, seed, file_name, "branch\n", "branch commit");
        runner
            .run_git(
                seed,
                GitRunMode::Mutation,
                ["push", "-u", remote_name, branch_name],
            )
            .expect("push branch");
    }

    fn setup_two_remote_fixture(runner: &ProcessRunner, temp: &TempDir) -> (PathBuf, PathBuf) {
        let origin_bare = temp.path().join("origin.git");
        let upstream_bare = temp.path().join("upstream.git");
        let seed_work = temp.path().join("seed");
        let upstream_seed = temp.path().join("upstream-seed");
        let local_work = temp.path().join("local");

        setup_remote_seed(
            runner,
            &origin_bare,
            &seed_work,
            "origin",
            "feat/stale",
            "stale.txt",
        );
        setup_remote_seed(
            runner,
            &upstream_bare,
            &upstream_seed,
            "upstream",
            "upstream-only",
            "upstream.txt",
        );

        runner
            .run_git(
                temp.path(),
                GitRunMode::Mutation,
                [
                    "clone",
                    &origin_bare.to_string_lossy(),
                    &local_work.to_string_lossy(),
                ],
            )
            .expect("clone local");
        runner
            .run_git(
                &local_work,
                GitRunMode::Mutation,
                [
                    "checkout",
                    "-b",
                    "feat/stale",
                    "--track",
                    "origin/feat/stale",
                ],
            )
            .expect("track feat/stale");
        git_commit(
            runner,
            &local_work,
            "local-only.txt",
            "keep me\n",
            "local commit on deleted remote branch",
        );
        runner
            .run_git(
                &local_work,
                GitRunMode::Mutation,
                [
                    "remote",
                    "add",
                    "upstream",
                    &upstream_bare.to_string_lossy(),
                ],
            )
            .expect("add upstream remote");

        (seed_work, local_work)
    }

    #[test]
    fn fetch_fetches_all_remotes_prunes_deleted_tracking_refs_and_keeps_local_branches() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let (seed_work, local_work) = setup_two_remote_fixture(&runner, &temp);

        // Delete `feat/stale` on origin and push a new commit to `origin/main`.
        runner
            .run_git(&seed_work, GitRunMode::Mutation, ["checkout", "main"])
            .expect("checkout main");
        git_commit(&runner, &seed_work, "main2.txt", "two\n", "main update");
        runner
            .run_git(&seed_work, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push origin main");
        runner
            .run_git(
                &seed_work,
                GitRunMode::Mutation,
                ["push", "origin", "--delete", "feat/stale"],
            )
            .expect("delete remote feat/stale");

        let result = run_fetch(&runner, &local_work).expect("run_fetch succeeds");
        assert_eq!(result.command, "git fetch --all --prune");

        let remote_refs = list_refs(&runner, &local_work, "refs/remotes");
        assert!(remote_refs.contains(&"origin/main".to_owned()));
        assert!(remote_refs.contains(&"upstream/upstream-only".to_owned()));
        assert!(
            !remote_refs.contains(&"origin/feat/stale".to_owned()),
            "deleted remote branch tracking ref must be pruned: {remote_refs:?}"
        );

        let local_refs = list_refs(&runner, &local_work, "refs/heads");
        assert!(local_refs.contains(&"main".to_owned()));
        assert!(
            local_refs.contains(&"feat/stale".to_owned()),
            "local branch must remain untouched even after remote tracking ref is pruned"
        );
    }

    #[test]
    fn fetch_with_no_remotes_succeeds() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo_with_main(&runner, &repo_dir);

        let result = run_fetch(&runner, &repo_dir).expect("fetch without remotes succeeds");
        assert_eq!(result.command, "git fetch --all --prune");
    }

    #[test]
    fn fetch_against_unreachable_remote_ends_promptly_with_command_and_error() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo_with_main(&runner, &repo_dir);
        let missing_remote = temp.path().join("does-not-exist.git");
        runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                ["remote", "add", "origin", &missing_remote.to_string_lossy()],
            )
            .expect("add missing remote");

        let started = Instant::now();
        let err = run_fetch(&runner, &repo_dir).expect_err("unreachable remote must fail");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(err.command.as_deref(), Some("git fetch --all --prune"));
        assert_ne!(err.message.trim(), "");
        assert_ne!(err.output.trim(), "");
    }
}
