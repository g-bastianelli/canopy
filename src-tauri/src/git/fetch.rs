use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass};
use crate::git::runner::{CancellableGitOutcome, GitRunMode, ProcessCancelToken, ProcessRunner};

const PROTECTED_FETCH_COMMAND: &str =
    "git fetch --all --prune --no-prune-tags --no-recurse-submodules";

/// Result returned when a manual fetch completes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FetchResult {
    pub command: String,
}

struct ValidatedRemoteFetch {
    remote: OsString,
    refspecs: Vec<OsString>,
}

fn safety_refusal(message: String) -> CommandError {
    CommandError {
        message: message.clone(),
        output: message,
        command: None,
        exit_code: None,
        failure_class: FailureClass::Other,
    }
}

fn with_protected_fetch_command(mut error: CommandError) -> CommandError {
    if error.command.is_some() {
        error.command = Some(PROTECTED_FETCH_COMMAND.to_owned());
    }
    error
}

fn parse_git_bool_bytes(value: Option<&[u8]>) -> bool {
    match value {
        None => true,
        Some(raw) => {
            let trimmed = raw.trim_ascii();
            trimmed.eq_ignore_ascii_case(b"true")
                || trimmed.eq_ignore_ascii_case(b"yes")
                || trimmed.eq_ignore_ascii_case(b"on")
                || trimmed == b"1"
        }
    }
}

fn is_safe_remote_tracking_destination(dst: &[u8]) -> bool {
    dst.starts_with(b"refs/remotes/")
        && dst.len() > b"refs/remotes/".len()
        && !dst
            .split(|&byte| byte == b'/')
            .any(|segment| segment.is_empty() || segment == b"." || segment == b"..")
}

fn validate_fetch_refspec_bytes(remote: &[u8], spec: &[u8]) -> Result<(), CommandError> {
    if spec.contains(&0) {
        return Err(safety_refusal(format!(
            "Refused automatic pruning fetch because remote `{}` contains an invalid NUL refspec.",
            String::from_utf8_lossy(remote)
        )));
    }
    let without_force = spec.strip_prefix(b"+").unwrap_or(spec);
    if without_force.starts_with(b"^") {
        return Ok(());
    }
    let Some(colon_pos) = without_force.iter().position(|&byte| byte == b':') else {
        return Ok(());
    };
    let dst = &without_force[colon_pos + 1..];
    if dst.is_empty() || is_safe_remote_tracking_destination(dst) {
        return Ok(());
    }

    Err(safety_refusal(format!(
        "Refused pruning fetch because remote `{}` configures fetch refspec `{}` targeting `{}` outside `refs/remotes/`, which could prune local branches or tags.",
        String::from_utf8_lossy(remote),
        String::from_utf8_lossy(spec),
        String::from_utf8_lossy(dst)
    )))
}

pub(crate) fn parse_remotes_list(stdout: &[u8]) -> Result<Vec<Vec<u8>>, CommandError> {
    let mut remotes = Vec::new();
    for line in stdout.split(|&byte| byte == b'\n') {
        if line.is_empty() {
            continue;
        }
        if line.contains(&0) {
            return Err(safety_refusal(
                "Refused pruning fetch because `git remote` returned an unrepresentable remote name."
                    .to_owned(),
            ));
        }
        remotes.push(line.to_vec());
    }
    Ok(remotes)
}

fn build_fetch_plan(
    remotes: &[Vec<u8>],
    config_stdout: &[u8],
) -> Result<Vec<ValidatedRemoteFetch>, CommandError> {
    let configured_remotes: HashSet<&[u8]> = remotes.iter().map(Vec::as_slice).collect();
    let mut skip_fetch: HashMap<&[u8], bool> = HashMap::new();
    let mut refspecs: HashMap<&[u8], Vec<OsString>> = HashMap::new();

    for entry in config_stdout.split(|&byte| byte == 0) {
        if entry.is_empty() {
            continue;
        }
        let (key_bytes, value_opt) = match entry.iter().position(|&byte| byte == b'\n') {
            Some(pos) => (&entry[..pos], Some(&entry[pos + 1..])),
            None => (entry, None),
        };
        let Some(rest) = key_bytes.strip_prefix(b"remote.") else {
            continue;
        };

        if let Some(remote) = rest
            .strip_suffix(b".skipfetchall")
            .or_else(|| rest.strip_suffix(b".skipdefaultupdate"))
        {
            if let Some(&canonical_remote) = configured_remotes.get(remote) {
                skip_fetch.insert(canonical_remote, parse_git_bool_bytes(value_opt));
            }
        } else if let Some(remote) = rest.strip_suffix(b".fetch")
            && let Some(&canonical_remote) = configured_remotes.get(remote)
        {
            let Some(val_bytes) = value_opt else {
                return Err(safety_refusal(format!(
                    "Refused pruning fetch because remote `{}` has an invalid `remote.<name>.fetch` setting without a value.",
                    String::from_utf8_lossy(canonical_remote)
                )));
            };
            // Empty `remote.<name>.fetch` values in git config do not erase earlier refspecs;
            // keep validating all non-empty entries so no branch-pruning spec is hidden.
            if !val_bytes.is_empty() {
                validate_fetch_refspec_bytes(canonical_remote, val_bytes)?;
                refspecs
                    .entry(canonical_remote)
                    .or_default()
                    .push(OsString::from_vec(val_bytes.to_vec()));
            }
        }
    }

    let mut plan = Vec::new();
    for remote in remotes {
        if skip_fetch.get(remote.as_slice()).copied().unwrap_or(false) {
            continue;
        }
        let specs = refspecs.remove(remote.as_slice()).unwrap_or_default();
        plan.push(ValidatedRemoteFetch {
            remote: OsString::from_vec(remote.clone()),
            refspecs: specs,
        });
    }
    Ok(plan)
}

/// Validates every `remote.<name>.fetch` entry configured for `remote` in
/// NUL-delimited `git config --list --null` output so a divergence pre-fetch
/// cannot overwrite local branches or tags.
pub(crate) fn validate_remote_fetch_config(
    config_stdout: &[u8],
    remote: &[u8],
) -> Result<(), CommandError> {
    if remote.contains(&0) {
        return Err(safety_refusal(
            "Refused fetch because remote name contains an invalid NUL byte.".to_owned(),
        ));
    }
    let mut fetch_key = Vec::with_capacity(b"remote..fetch".len() + remote.len());
    fetch_key.extend_from_slice(b"remote.");
    fetch_key.extend_from_slice(remote);
    fetch_key.extend_from_slice(b".fetch");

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
            return Err(safety_refusal(format!(
                "Refused fetch because remote `{}` has an invalid `remote.<name>.fetch` setting without a value.",
                String::from_utf8_lossy(remote)
            )));
        };
        if !val_bytes.is_empty() {
            validate_fetch_refspec_bytes(remote, val_bytes)?;
        }
    }
    Ok(())
}

fn build_remote_fetch_args(item: &ValidatedRemoteFetch) -> Vec<OsString> {
    let mut args = vec![
        OsString::from("fetch"),
        OsString::from("--no-prune-tags"),
        OsString::from("--no-recurse-submodules"),
    ];
    if item.refspecs.is_empty() {
        args.push(OsString::from("--no-prune"));
        args.push(OsString::from("--"));
        args.push(item.remote.clone());
    } else {
        args.push(OsString::from("--prune"));
        args.push(OsString::from("--"));
        args.push(item.remote.clone());
        args.extend(item.refspecs.iter().cloned());
    }
    args
}

fn prepare_safe_fetch_plan_sync(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Vec<ValidatedRemoteFetch>, CommandError> {
    let remotes_output = runner.run_git(repo_path, GitRunMode::Read, ["remote"])?;
    let remotes = parse_remotes_list(&remotes_output.stdout)?;
    if remotes.is_empty() {
        return Ok(Vec::new());
    }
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
    build_fetch_plan(&remotes, &config_output.stdout)
}

fn prepare_safe_fetch_plan_cancellable(
    runner: &ProcessRunner,
    repo_path: &Path,
    cancel: &Arc<ProcessCancelToken>,
) -> Result<Vec<ValidatedRemoteFetch>, CancellableGitOutcome> {
    let remotes_output =
        match runner.run_git_cancellable(repo_path, GitRunMode::Read, ["remote"], cancel) {
            CancellableGitOutcome::Completed(Ok(output)) => output,
            other @ (CancellableGitOutcome::Cancelled
            | CancellableGitOutcome::Completed(Err(_))) => {
                return Err(other);
            }
        };
    let remotes = match parse_remotes_list(&remotes_output.stdout) {
        Ok(list) => list,
        Err(error) => return Err(CancellableGitOutcome::Completed(Err(error))),
    };
    if remotes.is_empty() {
        return Ok(Vec::new());
    }
    let config_output = match runner.run_git_cancellable_config_probe(
        repo_path,
        None,
        ["config", "--list", "--null"],
        cancel,
    ) {
        CancellableGitOutcome::Completed(Ok(output)) => output,
        other @ (CancellableGitOutcome::Cancelled | CancellableGitOutcome::Completed(Err(_))) => {
            return Err(other);
        }
    };
    if !config_output.success {
        return Err(CancellableGitOutcome::Completed(Err(
            CommandError::from_git_failure(
                config_output.command,
                config_output.exit_code,
                &config_output.stdout,
                &config_output.stderr,
                FailureClass::Other,
            ),
        )));
    }
    build_fetch_plan(&remotes, &config_output.stdout)
        .map_err(|error| CancellableGitOutcome::Completed(Err(error)))
}

/// Fetches every active remote using validated refspecs, pruning deleted
/// remote-tracking refs without touching local branches or tags (AC-038, AC-046).
pub(crate) fn run_fetch(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<FetchResult, CommandError> {
    let plan = prepare_safe_fetch_plan_sync(runner, repo_path)?;
    for item in &plan {
        let args = build_remote_fetch_args(item);
        runner
            .run_git(
                repo_path,
                GitRunMode::Mutation,
                args.iter().map(OsString::as_os_str),
            )
            .map_err(with_protected_fetch_command)?;
    }
    Ok(FetchResult {
        command: PROTECTED_FETCH_COMMAND.to_owned(),
    })
}

/// Runs a cancellable fetch using validated refspecs for background automatic
/// fetch without touching local branches or tags (AC-039, AC-040, AC-080).
pub(crate) fn run_cancellable_fetch(
    runner: &ProcessRunner,
    repo_path: &Path,
    cancel: &Arc<ProcessCancelToken>,
) -> CancellableGitOutcome {
    let plan = match prepare_safe_fetch_plan_cancellable(runner, repo_path, cancel) {
        Ok(plan) => plan,
        Err(outcome) => return outcome,
    };
    for item in &plan {
        let args = build_remote_fetch_args(item);
        match runner.run_git_cancellable(
            repo_path,
            GitRunMode::Mutation,
            args.iter().map(OsString::as_os_str),
            cancel,
        ) {
            CancellableGitOutcome::Completed(Ok(_)) => {}
            CancellableGitOutcome::Completed(Err(error)) => {
                return CancellableGitOutcome::Completed(Err(with_protected_fetch_command(error)));
            }
            CancellableGitOutcome::Cancelled => return CancellableGitOutcome::Cancelled,
        }
    }
    let last_command = OsStr::from_bytes(PROTECTED_FETCH_COMMAND.as_bytes()).to_os_string();
    let _ = last_command;
    CancellableGitOutcome::Completed(Ok(crate::git::runner::ProcessOutput {
        stdout: Vec::new(),
        stderr: Vec::new(),
        exit_code: Some(0),
        success: true,
        command: PROTECTED_FETCH_COMMAND.to_owned(),
    }))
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
        assert_eq!(result.command, PROTECTED_FETCH_COMMAND);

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
        assert_eq!(result.command, PROTECTED_FETCH_COMMAND);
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
        assert_eq!(err.command.as_deref(), Some(PROTECTED_FETCH_COMMAND));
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
        // Empty trailing `remote.origin.fetch` must NOT hide earlier branch-pruning refspecs.
        runner
            .run_git(
                &local_work,
                GitRunMode::Mutation,
                ["config", "--add", "remote.origin.fetch", ""],
            )
            .expect("add empty trailing refspec");

        let manual_err =
            run_fetch(&runner, &local_work).expect_err("dangerous refspec must be refused");
        assert_eq!(
            manual_err.command, None,
            "safety refusal must not suggest running an unsafe command in the terminal"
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
    fn fetch_allows_push_mirror_and_validates_nbsp_remote_and_skip_synonyms() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let origin_bare = temp.path().join("origin.git");
        let mirror_bare = temp.path().join("mirror.git");
        let seed_work = temp.path().join("seed");
        init_bare_remote(&runner, &origin_bare);
        init_bare_remote(&runner, &mirror_bare);
        setup_remote_seed(
            &runner,
            &origin_bare,
            &seed_work,
            "origin",
            "feat/mirror-seed",
            "mirror-seed.txt",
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
                [
                    "remote",
                    "add",
                    "--mirror=push",
                    "pushmirror",
                    &mirror_bare.to_string_lossy(),
                ],
            )
            .expect("add push mirror remote");
        runner
            .run_git(
                &seed_work,
                GitRunMode::Mutation,
                ["push", &mirror_bare.to_string_lossy(), "main"],
            )
            .expect("populate push mirror remote");
        run_fetch(&runner, &local_work)
            .expect("push mirror with no fetch refspecs must allow safe origin fetch");

        // Remote name ending in NBSP + skipFetchAll=true overridden by skipDefaultUpdate=false.
        let nbsp_remote = "evil\u{00a0}";
        runner
            .run_git(
                &local_work,
                GitRunMode::Mutation,
                ["remote", "add", nbsp_remote, &origin_bare.to_string_lossy()],
            )
            .expect("add nbsp remote");
        runner
            .run_git(
                &local_work,
                GitRunMode::Mutation,
                [
                    "config",
                    &format!("remote.{nbsp_remote}.skipFetchAll"),
                    "true",
                ],
            )
            .expect("set skipFetchAll=true");
        runner
            .run_git(
                &local_work,
                GitRunMode::Mutation,
                [
                    "config",
                    &format!("remote.{nbsp_remote}.skipDefaultUpdate"),
                    "false",
                ],
            )
            .expect("override with skipDefaultUpdate=false");
        runner
            .run_git(
                &local_work,
                GitRunMode::Mutation,
                [
                    "config",
                    "--replace-all",
                    &format!("remote.{nbsp_remote}.fetch"),
                    "+refs/heads/subset/*:refs/heads/nbsp/*",
                ],
            )
            .expect("set dangerous fetch refspec on nbsp remote");

        let nbsp_err = run_fetch(&runner, &local_work)
            .expect_err("nbsp remote with re-enabled skipDefaultUpdate must still be refused");
        assert_eq!(nbsp_err.command, None);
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
    fn fetch_does_not_invoke_core_askpass_on_http_401_challenge() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::os::unix::fs::PermissionsExt;
        use std::sync::atomic::{AtomicBool, Ordering};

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

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind 401 server");
        let port = listener.local_addr().expect("local_addr").port();
        listener.set_nonblocking(true).expect("set nonblocking");
        let stop_server = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_server);
        let server_handle = std::thread::spawn(move || {
            while !stop_clone.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let mut buf = [0_u8; 1024];
                        let _ = stream.read(&mut buf);
                        let _ = stream.write_all(
                            b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"Canopy\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let url = format!("http://127.0.0.1:{port}/repo.git");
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
                ["remote", "add", "origin", &url],
            )
            .expect("add 401 remote");

        // Control check: without Canopy's askpass suppression, git invokes core.askPass on HTTP 401.
        let git_bin = runner
            .shell_env()
            .executable(ExecutableKind::Git)
            .expect("git binary");
        let _ = std::process::Command::new(git_bin)
            .current_dir(&repo_dir)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env_remove("GIT_ASKPASS")
            .args(["fetch", "origin"])
            .output();
        assert!(
            askpass_marker.exists(),
            "test precondition: HTTP 401 must invoke core.askPass without suppression"
        );
        fs::remove_file(&askpass_marker).expect("clear marker before runner checks");

        let _ = run_fetch(&runner, &repo_dir);
        assert!(
            !askpass_marker.exists(),
            "manual fetch must never invoke core.askPass on HTTP 401"
        );

        let cancel = Arc::new(ProcessCancelToken::new());
        let _ = run_cancellable_fetch(&runner, &repo_dir, &cancel);
        assert!(
            !askpass_marker.exists(),
            "automatic fetch must never invoke core.askPass on HTTP 401"
        );

        stop_server.store(true, Ordering::Relaxed);
        let _ = server_handle.join();
    }
}
