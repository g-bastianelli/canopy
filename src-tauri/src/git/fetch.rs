use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass};
use crate::git::runner::{CancellableGitOutcome, GitRunMode, ProcessCancelToken, ProcessRunner};

pub(crate) const FETCH_ALL_PRUNE_ARGS: [&str; 3] = ["fetch", "--all", "--prune"];
const FETCH_COMMAND_LINE: &str = "git fetch --all --prune";

/// Result returned when a manual fetch completes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FetchResult {
    pub command: String,
}

fn parse_git_bool(value: Option<&str>) -> bool {
    match value {
        None => true,
        Some(raw) => {
            let trimmed = raw.trim();
            trimmed.eq_ignore_ascii_case("true")
                || trimmed.eq_ignore_ascii_case("yes")
                || trimmed.eq_ignore_ascii_case("on")
                || trimmed == "1"
        }
    }
}

fn is_safe_remote_tracking_destination(dst: &str) -> bool {
    dst.starts_with("refs/remotes/")
        && dst.len() > "refs/remotes/".len()
        && !dst
            .split('/')
            .any(|segment| segment.is_empty() || segment == "." || segment == "..")
}

fn validate_fetch_refspec(remote: &str, spec: &str) -> Result<(), CommandError> {
    let trimmed = spec.trim();
    let without_force = trimmed.strip_prefix('+').unwrap_or(trimmed);
    if without_force.starts_with('^') {
        return Ok(());
    }
    let Some((_, dst)) = without_force.split_once(':') else {
        return Ok(());
    };
    if dst.is_empty() || is_safe_remote_tracking_destination(dst) {
        return Ok(());
    }

    let message = format!(
        "Refused `git fetch --all --prune` because remote `{remote}` configures fetch refspec `{trimmed}` targeting `{dst}` outside `refs/remotes/`, which could prune local branches or tags."
    );
    Err(CommandError::from_git_failure(
        FETCH_COMMAND_LINE.to_owned(),
        None,
        b"",
        message.as_bytes(),
        FailureClass::Other,
    ))
}

fn build_prune_tags_override_env(remotes: &[String]) -> Vec<(String, String)> {
    let mut keys = Vec::with_capacity(1 + remotes.len());
    keys.push("fetch.pruneTags".to_owned());
    for remote in remotes {
        keys.push(format!("remote.{remote}.pruneTags"));
    }

    let mut pairs = Vec::with_capacity(1 + keys.len() * 2);
    pairs.push(("GIT_CONFIG_COUNT".to_owned(), keys.len().to_string()));
    for (index, key) in keys.into_iter().enumerate() {
        pairs.push((format!("GIT_CONFIG_KEY_{index}"), key));
        pairs.push((format!("GIT_CONFIG_VALUE_{index}"), "false".to_owned()));
    }
    pairs
}

fn prepare_safe_fetch_env(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Vec<(String, String)>, CommandError> {
    let remotes_output = runner.run_git(repo_path, GitRunMode::Read, ["remote"])?;
    let remotes: Vec<String> = String::from_utf8_lossy(&remotes_output.stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect();
    if remotes.is_empty() {
        return Ok(build_prune_tags_override_env(&remotes));
    }

    let configured_remotes: HashSet<&str> = remotes.iter().map(String::as_str).collect();
    let config_output =
        runner.run_git(repo_path, GitRunMode::Read, ["config", "--list", "--null"])?;

    let mut skip_fetch_all: HashMap<&str, bool> = HashMap::new();
    let mut mirror_remotes: HashMap<&str, bool> = HashMap::new();
    let mut refspecs: HashMap<&str, Vec<String>> = HashMap::new();

    for entry in config_output.stdout.split(|&byte| byte == 0) {
        if entry.is_empty() {
            continue;
        }
        let (key_bytes, value_opt) = match entry.iter().position(|&byte| byte == b'\n') {
            Some(pos) => (&entry[..pos], Some(&entry[pos + 1..])),
            None => (entry, None),
        };
        let key = String::from_utf8_lossy(key_bytes);
        let Some(rest) = key.strip_prefix("remote.") else {
            continue;
        };

        if let Some(remote) = rest.strip_suffix(".skipfetchall") {
            if let Some(&canonical_remote) = configured_remotes.get(remote) {
                let value = value_opt.map(|bytes| String::from_utf8_lossy(bytes));
                skip_fetch_all.insert(canonical_remote, parse_git_bool(value.as_deref()));
            }
        } else if let Some(remote) = rest.strip_suffix(".mirror") {
            if let Some(&canonical_remote) = configured_remotes.get(remote) {
                let value = value_opt.map(|bytes| String::from_utf8_lossy(bytes));
                mirror_remotes.insert(canonical_remote, parse_git_bool(value.as_deref()));
            }
        } else if let Some(remote) = rest.strip_suffix(".fetch")
            && let Some(&canonical_remote) = configured_remotes.get(remote)
        {
            let value = value_opt
                .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
                .unwrap_or_default();
            let specs = refspecs.entry(canonical_remote).or_default();
            if value.is_empty() {
                specs.clear();
            } else {
                specs.push(value);
            }
        }
    }

    for remote in &remotes {
        if skip_fetch_all
            .get(remote.as_str())
            .copied()
            .unwrap_or(false)
        {
            continue;
        }
        if mirror_remotes
            .get(remote.as_str())
            .copied()
            .unwrap_or(false)
        {
            let message = format!(
                "Refused `git fetch --all --prune` because remote `{remote}` enables `remote.{remote}.mirror = true`, which could prune local branches or tags."
            );
            return Err(CommandError::from_git_failure(
                FETCH_COMMAND_LINE.to_owned(),
                None,
                b"",
                message.as_bytes(),
                FailureClass::Other,
            ));
        }
        if let Some(specs) = refspecs.get(remote.as_str()) {
            for spec in specs {
                validate_fetch_refspec(remote, spec)?;
            }
        }
    }

    Ok(build_prune_tags_override_env(&remotes))
}

/// Fetches every configured remote and prunes deleted remote-tracking refs
/// without touching any local branch or tag (AC-038, AC-046).
pub(crate) fn run_fetch(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<FetchResult, CommandError> {
    let extra_env = prepare_safe_fetch_env(runner, repo_path)?;
    let env_refs: Vec<(&str, &str)> = extra_env
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let output = runner.run_git_with_env(
        repo_path,
        GitRunMode::Mutation,
        FETCH_ALL_PRUNE_ARGS,
        &env_refs,
    )?;
    Ok(FetchResult {
        command: output.command,
    })
}

/// Runs a cancellable `git fetch --all --prune` for background automatic fetch
/// without touching local branches or tags (AC-039, AC-040, AC-080).
pub(crate) fn run_cancellable_fetch(
    runner: &ProcessRunner,
    repo_path: &Path,
    cancel: &Arc<ProcessCancelToken>,
) -> CancellableGitOutcome {
    if cancel.is_cancelled() {
        return CancellableGitOutcome::Cancelled;
    }
    let extra_env = match prepare_safe_fetch_env(runner, repo_path) {
        Ok(env) => env,
        Err(error) => {
            if cancel.is_cancelled() {
                return CancellableGitOutcome::Cancelled;
            }
            return CancellableGitOutcome::Completed(Err(error));
        }
    };
    if cancel.is_cancelled() {
        return CancellableGitOutcome::Cancelled;
    }
    let env_refs: Vec<(&str, &str)> = extra_env
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    runner.run_git_cancellable_with_env(
        repo_path,
        GitRunMode::Mutation,
        FETCH_ALL_PRUNE_ARGS,
        &env_refs,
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

    #[test]
    fn fetch_refuses_refspec_that_prunes_local_branches() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let origin_bare = temp.path().join("origin.git");
        let seed_work = temp.path().join("seed");
        init_bare_remote(&runner, &origin_bare);
        setup_remote_seed(
            &runner,
            &origin_bare,
            &seed_work,
            "origin",
            "feat/seed",
            "seed.txt",
        );

        let local_work = temp.path().join("local");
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
            .expect("clone origin");
        runner
            .run_git(
                &local_work,
                GitRunMode::Mutation,
                ["branch", "imported/local-only", "HEAD"],
            )
            .expect("create imported/local-only");
        runner
            .run_git(
                &local_work,
                GitRunMode::Mutation,
                [
                    "config",
                    "--add",
                    "remote.origin.fetch",
                    "+refs/heads/subset/*:refs/heads/imported/*",
                ],
            )
            .expect("add dangerous refspec");

        let manual_err =
            run_fetch(&runner, &local_work).expect_err("dangerous refspec must be refused");
        assert_eq!(
            manual_err.command.as_deref(),
            Some("git fetch --all --prune")
        );
        assert!(
            list_refs(&runner, &local_work, "refs/heads")
                .contains(&"imported/local-only".to_owned()),
            "local branch must remain untouched"
        );

        let cancel = Arc::new(ProcessCancelToken::new());
        let auto_outcome = run_cancellable_fetch(&runner, &local_work, &cancel);
        assert!(matches!(
            auto_outcome,
            CancellableGitOutcome::Completed(Err(_))
        ));
        assert!(
            list_refs(&runner, &local_work, "refs/heads")
                .contains(&"imported/local-only".to_owned()),
            "local branch must remain untouched on automatic fetch path too"
        );
    }

    #[test]
    fn fetch_preserves_local_tags_even_when_prune_tags_is_configured() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let origin_bare = temp.path().join("origin.git");
        let seed_work = temp.path().join("seed");
        init_bare_remote(&runner, &origin_bare);
        setup_remote_seed(
            &runner,
            &origin_bare,
            &seed_work,
            "origin",
            "feat/tag-seed",
            "tag-seed.txt",
        );

        let local_work = temp.path().join("local");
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
            .expect("clone origin");
        runner
            .run_git(&local_work, GitRunMode::Mutation, ["tag", "local-only"])
            .expect("create local-only tag");
        runner
            .run_git(
                &local_work,
                GitRunMode::Mutation,
                ["config", "fetch.pruneTags", "true"],
            )
            .expect("enable fetch.pruneTags");
        runner
            .run_git(
                &local_work,
                GitRunMode::Mutation,
                ["config", "remote.origin.pruneTags", "true"],
            )
            .expect("enable remote.origin.pruneTags");

        run_fetch(&runner, &local_work).expect("fetch succeeds without pruning tags");
        assert!(
            list_refs(&runner, &local_work, "refs/tags").contains(&"local-only".to_owned()),
            "local tag must not be pruned by fetch --all --prune"
        );
    }

    #[test]
    fn fetch_does_not_invoke_core_askpass_prompt() {
        use std::os::unix::fs::PermissionsExt;

        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_repo_with_main(&runner, &repo_dir);

        let askpass_marker = temp.path().join("askpass-invoked");
        let askpass_script = temp.path().join("askpass.sh");
        fs::write(
            &askpass_script,
            format!(
                "#!/bin/sh\n/usr/bin/touch \"{}\"\nexit 1\n",
                askpass_marker.display()
            ),
        )
        .expect("write askpass script");
        let mut perms = fs::metadata(&askpass_script).expect("stat").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&askpass_script, perms).expect("chmod");

        runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                ["config", "core.askPass", &askpass_script.to_string_lossy()],
            )
            .expect("configure core.askPass");
        runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                ["config", "credential.helper", ""],
            )
            .expect("clear credential.helper");
        runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                ["remote", "add", "origin", "https://127.0.0.1:9/repo.git"],
            )
            .expect("add unreachable https remote");

        let _ = run_fetch(&runner, &repo_dir);
        assert!(
            !askpass_marker.exists(),
            "manual fetch must never invoke core.askPass"
        );

        let cancel = Arc::new(ProcessCancelToken::new());
        let _ = run_cancellable_fetch(&runner, &repo_dir, &cancel);
        assert!(
            !askpass_marker.exists(),
            "automatic fetch must never invoke core.askPass"
        );
    }
}
