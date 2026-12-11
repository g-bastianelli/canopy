use std::ffi::{OsStr, OsString};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass, format_command_line};
use crate::git::fetch::parse_remotes_list;
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::git::status::{RepositoryOperation, read_working_copy_status};
use crate::repositories::registry::RepositoryId;

/// Pull strategy chosen by the user or deferred to git's repository config (AC-041, AC-087).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PullStrategy {
    Default,
    Rebase,
    Merge,
}

impl PullStrategy {
    pub(crate) const fn args(self) -> &'static [&'static str] {
        match self {
            Self::Default => &["pull"],
            Self::Rebase => &["pull", "--rebase"],
            Self::Merge => &["pull", "--no-rebase"],
        }
    }

    pub(crate) const fn equivalent_command(self) -> &'static str {
        match self {
            Self::Default => "git pull",
            Self::Rebase => "git pull --rebase",
            Self::Merge => "git pull --no-rebase",
        }
    }

    pub(crate) const fn operation_name(self) -> &'static str {
        match self {
            Self::Default => "pull",
            Self::Rebase => "pull with rebase",
            Self::Merge => "pull with merge",
        }
    }
}

/// Availability of Pull on the checked-out branch (AC-041).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PullTarget {
    #[serde(rename_all = "camelCase")]
    Available {
        branch: String,
        upstream: String,
    },
    #[serde(rename_all = "camelCase")]
    NoUpstream {
        branch: String,
    },
    Detached,
    #[serde(rename_all = "camelCase")]
    Unborn {
        branch: String,
    },
    #[serde(rename_all = "camelCase")]
    Unavailable {
        error: CommandError,
    },
}

/// Pull availability snapshot for an open repository tab.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryPullTarget {
    pub repository_id: RepositoryId,
    pub target: PullTarget,
}

/// Explicit remote and source ref for pulling when the branch has no
/// configured upstream (used after a rejected first push, AC-045).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PullExplicitTarget {
    pub remote_identity: String,
    pub merge_identity: String,
}

/// Outcome of running `git pull` on the current branch (AC-041, AC-087).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PullResult {
    pub branch: String,
    pub upstream: String,
    pub command: String,
    pub strategy: PullStrategy,
    pub stopped_with_conflicts: bool,
    pub operation: RepositoryOperation,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct BranchPullConfig {
    pub(crate) remote: Option<Vec<u8>>,
    pub(crate) merge: Option<Vec<u8>>,
    pub(crate) has_strategy: bool,
}

enum CurrentHeadBranch {
    Branch { name: String, raw_bytes: Vec<u8> },
    Detached,
}

/// Parses `<ahead>\t<behind>` from `git rev-list --left-right --count HEAD...@{upstream}`.
#[must_use]
pub(crate) fn parse_ahead_behind_counts(stdout: &[u8]) -> Option<(u32, u32)> {
    let text = std::str::from_utf8(stdout).ok()?;
    let mut parts = text.split_whitespace();
    let ahead = parts.next()?.parse::<u32>().ok()?;
    let behind = parts.next()?.parse::<u32>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((ahead, behind))
}

/// Parses NUL-delimited `git config --list --null` entries for the checked-out
/// branch's upstream (`remote`, `merge`) and whether any pull strategy setting
/// (`branch.<name>.rebase`, `pull.rebase`, `pull.ff`) is configured (D8).
#[must_use]
pub(crate) fn parse_branch_pull_config(
    config_null: &[u8],
    branch_bytes: &[u8],
) -> BranchPullConfig {
    let mut remote_key = Vec::with_capacity(b"branch..remote".len() + branch_bytes.len());
    remote_key.extend_from_slice(b"branch.");
    remote_key.extend_from_slice(branch_bytes);
    remote_key.extend_from_slice(b".remote");

    let mut merge_key = Vec::with_capacity(b"branch..merge".len() + branch_bytes.len());
    merge_key.extend_from_slice(b"branch.");
    merge_key.extend_from_slice(branch_bytes);
    merge_key.extend_from_slice(b".merge");

    let mut branch_rebase_key = Vec::with_capacity(b"branch..rebase".len() + branch_bytes.len());
    branch_rebase_key.extend_from_slice(b"branch.");
    branch_rebase_key.extend_from_slice(branch_bytes);
    branch_rebase_key.extend_from_slice(b".rebase");

    let mut result = BranchPullConfig::default();

    for entry in config_null.split(|&byte| byte == 0) {
        if entry.is_empty() {
            continue;
        }
        let (key, value_opt) = match entry.iter().position(|&byte| byte == b'\n') {
            Some(pos) => (&entry[..pos], Some(&entry[pos + 1..])),
            None => (entry, None),
        };

        if key == remote_key.as_slice() {
            result.remote = value_opt.filter(|val| !val.is_empty()).map(<[u8]>::to_vec);
        } else if key == merge_key.as_slice() {
            result.merge = value_opt.filter(|val| !val.is_empty()).map(<[u8]>::to_vec);
        } else if key == b"pull.rebase" || key == b"pull.ff" || key == branch_rebase_key.as_slice()
        {
            result.has_strategy = true;
        }
    }

    result
}

/// Formats a display upstream ref name from `branch.<name>.remote` and
/// `branch.<name>.merge` when `@{upstream}` cannot be abbreviated locally yet.
#[must_use]
pub(crate) fn format_fallback_upstream(remote: &[u8], merge: &[u8]) -> String {
    let short_merge = merge.strip_prefix(b"refs/heads/").unwrap_or(merge);
    if remote == b"." {
        String::from_utf8_lossy(short_merge).into_owned()
    } else {
        format!(
            "{}/{}",
            String::from_utf8_lossy(remote),
            String::from_utf8_lossy(short_merge)
        )
    }
}

fn read_current_head_branch(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<CurrentHeadBranch, CommandError> {
    let symref = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["symbolic-ref", "--quiet", "HEAD"],
    )?;
    if symref.success {
        let trimmed = symref.stdout.strip_suffix(b"\n").unwrap_or(&symref.stdout);
        let raw_bytes = trimmed.strip_prefix(b"refs/heads/").unwrap_or(trimmed);
        let name = String::from_utf8_lossy(raw_bytes).into_owned();
        return Ok(CurrentHeadBranch::Branch {
            name,
            raw_bytes: raw_bytes.to_vec(),
        });
    }
    if symref.exit_code == Some(1) {
        return Ok(CurrentHeadBranch::Detached);
    }
    Err(CommandError::from_git_failure(
        symref.command,
        symref.exit_code,
        &symref.stdout,
        &symref.stderr,
        FailureClass::Other,
    ))
}

fn read_pull_config(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_bytes: &[u8],
) -> Result<(BranchPullConfig, Vec<u8>), CommandError> {
    let output = runner.run_git_config_probe(repo_path, None, ["config", "--list", "--null"])?;
    if !output.success {
        return Err(CommandError::from_git_failure(
            output.command,
            output.exit_code,
            &output.stdout,
            &output.stderr,
            FailureClass::Other,
        ));
    }
    let config = parse_branch_pull_config(&output.stdout, branch_bytes);
    Ok((config, output.stdout))
}

fn resolve_upstream_display_name(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &[u8],
    merge: &[u8],
) -> String {
    if let Ok(out) = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--abbrev-ref", "--quiet", "@{upstream}"],
    ) && out.success
    {
        let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if !text.is_empty() {
            return text;
        }
    }
    format_fallback_upstream(remote, merge)
}

fn has_head_commit(runner: &ProcessRunner, repo_path: &Path) -> Result<bool, CommandError> {
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    )?;
    if output.success {
        return Ok(true);
    }
    if output.exit_code == Some(1) {
        return Ok(false);
    }
    Err(CommandError::from_git_failure(
        output.command,
        output.exit_code,
        &output.stdout,
        &output.stderr,
        FailureClass::Other,
    ))
}

/// Reads whether Pull is available for the currently checked-out branch.
pub(crate) fn read_pull_target(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<PullTarget, CommandError> {
    let CurrentHeadBranch::Branch { name, raw_bytes } =
        read_current_head_branch(runner, repo_path)?
    else {
        return Ok(PullTarget::Detached);
    };

    let (config, _) = read_pull_config(runner, repo_path, &raw_bytes)?;
    if let (Some(remote), Some(merge)) = (config.remote.as_deref(), config.merge.as_deref()) {
        let upstream = resolve_upstream_display_name(runner, repo_path, remote, merge);
        return Ok(PullTarget::Available {
            branch: name,
            upstream,
        });
    }

    if has_head_commit(runner, repo_path)? {
        Ok(PullTarget::NoUpstream { branch: name })
    } else {
        Ok(PullTarget::Unborn { branch: name })
    }
}

fn failure_with_equivalent_command(
    runner: &ProcessRunner,
    repo_path: &Path,
    command: &str,
    exit_code: Option<i32>,
    stdout: &[u8],
    stderr: &[u8],
) -> CommandError {
    let failure_class =
        runner
            .detect_index_lock(repo_path)
            .map_or(FailureClass::Other, |lock_path| FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            });
    CommandError::from_git_failure(command.to_owned(), exit_code, stdout, stderr, failure_class)
}

fn encode_bytes_hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

const fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn decode_bytes_hex(hex: &str) -> Option<Vec<u8>> {
    let (pairs, remainder) = hex.as_bytes().as_chunks::<2>();
    if !remainder.is_empty() {
        return None;
    }
    let mut out = Vec::with_capacity(pairs.len());
    for &[hi, lo] in pairs {
        let high = hex_nibble(hi)?;
        let low = hex_nibble(lo)?;
        out.push((high << 4) | low);
    }
    Some(out)
}

fn encode_upstream_identity(remote: &[u8], merge: &[u8]) -> String {
    format!("{}:{}", encode_bytes_hex(remote), encode_bytes_hex(merge))
}

fn validate_merge_source_ref(merge: &[u8]) -> Result<(), CommandError> {
    let invalid_bytes = merge.is_empty()
        || merge.starts_with(b"+")
        || merge.starts_with(b"^")
        || merge.starts_with(b"-")
        || merge.windows(2).any(|pair| pair == b"..")
        || merge.iter().any(|&byte| {
            byte == 0
                || byte == b':'
                || byte == b'*'
                || byte == b'?'
                || byte == b'['
                || byte <= 0x20
                || byte == 0x7f
        });
    if invalid_bytes {
        let message = format!(
            "Refused pull because configured upstream merge ref `{}` is not a safe single source reference.",
            String::from_utf8_lossy(merge)
        );
        return Err(CommandError {
            message: message.clone(),
            output: message,
            command: None,
            exit_code: None,
            failure_class: FailureClass::Other,
        });
    }
    Ok(())
}

fn count_ahead_behind(
    runner: &ProcessRunner,
    repo_path: &Path,
    range: &str,
) -> Result<Option<(u32, u32)>, CommandError> {
    let rev_list = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["rev-list", "--left-right", "--count", range],
    )?;
    if rev_list.success {
        Ok(parse_ahead_behind_counts(&rev_list.stdout))
    } else {
        Ok(None)
    }
}

struct DivergencePreflightTarget<'a> {
    branch_name: &'a str,
    branch_bytes: &'a [u8],
    remote: &'a [u8],
    merge: &'a [u8],
    config_stdout: &'a [u8],
    equivalent_command: &'a str,
    upstream_display_override: Option<&'a str>,
}

fn fetch_and_check_divergence(
    runner: &ProcessRunner,
    repo_path: &Path,
    target: &DivergencePreflightTarget<'_>,
) -> Result<String, CommandError> {
    let upstream = match target.upstream_display_override {
        Some(display) => display.to_owned(),
        None => resolve_upstream_display_name(runner, repo_path, target.remote, target.merge),
    };
    let counts = if target.remote == b"." {
        count_ahead_behind(runner, repo_path, "HEAD...@{upstream}")?
    } else {
        crate::git::fetch::validate_remote_fetch_config(target.config_stdout, target.remote)?;
        validate_merge_source_ref(target.merge)?;
        let fetch_args = [
            OsStr::new("fetch"),
            OsStr::new("--no-prune"),
            OsStr::new("--no-prune-tags"),
            OsStr::new("--no-recurse-submodules"),
            OsStr::new("--"),
            OsStr::from_bytes(target.remote),
        ];
        let fetch_output = runner.run_git_output(repo_path, GitRunMode::Mutation, fetch_args)?;
        if !fetch_output.success {
            return Err(failure_with_equivalent_command(
                runner,
                repo_path,
                target.equivalent_command,
                fetch_output.exit_code,
                &fetch_output.stdout,
                &fetch_output.stderr,
            ));
        }

        // Fetch only the configured source ref into `FETCH_HEAD` (no tags, no refspec
        // destination) so deleted upstreams fail immediately instead of matching a
        // stale non-pruned `@{upstream}` ref, and single-branch clones work too.
        let ref_fetch_args = [
            OsStr::new("fetch"),
            OsStr::new("--no-tags"),
            OsStr::new("--no-prune"),
            OsStr::new("--no-prune-tags"),
            OsStr::new("--no-recurse-submodules"),
            OsStr::new("--"),
            OsStr::from_bytes(target.remote),
            OsStr::from_bytes(target.merge),
        ];
        let ref_fetch = runner.run_git_output(repo_path, GitRunMode::Mutation, ref_fetch_args)?;
        if !ref_fetch.success {
            return Err(failure_with_equivalent_command(
                runner,
                repo_path,
                target.equivalent_command,
                ref_fetch.exit_code,
                &ref_fetch.stdout,
                &ref_fetch.stderr,
            ));
        }
        count_ahead_behind(runner, repo_path, "HEAD...FETCH_HEAD")?
    };

    if let Some((ahead, behind)) = counts
        && ahead > 0
        && behind > 0
    {
        return Err(CommandError::divergent_pull_without_strategy(
            target.branch_name.to_owned(),
            encode_bytes_hex(target.branch_bytes),
            upstream,
            encode_upstream_identity(target.remote, target.merge),
            ahead,
            behind,
            target.equivalent_command.to_owned(),
        ));
    }

    Ok(upstream)
}

/// Updates the current branch from its upstream using the repository's own pull
/// configuration (`Default`) or an explicit one-shot strategy (`Rebase`/`Merge`),
/// detecting divergent pulls without a configured strategy before running `git pull`
/// (AC-041, AC-042, AC-087, AC-046, D8).
#[cfg(test)]
pub(crate) fn run_pull(
    runner: &ProcessRunner,
    repo_path: &Path,
    strategy: PullStrategy,
    expected_branch_identity: Option<&str>,
    expected_upstream_identity: Option<&str>,
) -> Result<PullResult, CommandError> {
    run_pull_with_target(
        runner,
        repo_path,
        strategy,
        expected_branch_identity,
        expected_upstream_identity,
        None,
    )
}

struct ResolvedPullTarget {
    remote: Vec<u8>,
    merge: Vec<u8>,
    upstream_display: String,
    args: Vec<OsString>,
    equivalent_command: String,
}

fn resolve_explicit_pull_target(
    runner: &ProcessRunner,
    repo_path: &Path,
    strategy: PullStrategy,
    explicit: &PullExplicitTarget,
    config_stdout: &[u8],
) -> Result<ResolvedPullTarget, CommandError> {
    let remotes_out = runner.run_git(repo_path, GitRunMode::Read, ["remote"])?;
    let remotes = parse_remotes_list(&remotes_out.stdout)?;
    let remote = remotes
        .into_iter()
        .find(|candidate| encode_bytes_hex(candidate) == explicit.remote_identity)
        .ok_or_else(|| CommandError::internal("Selected remote is no longer configured."))?;

    let merge = decode_bytes_hex(&explicit.merge_identity).ok_or_else(|| {
        CommandError::internal("Refused pull because target ref identity is invalid.")
    })?;
    validate_merge_source_ref(&merge)?;
    crate::git::fetch::validate_remote_fetch_config(config_stdout, &remote)?;

    let mut args: Vec<OsString> = strategy.args().iter().map(OsString::from).collect();
    args.push(OsString::from("--"));
    args.push(OsString::from_vec(remote.clone()));
    args.push(OsString::from_vec(merge.clone()));
    let equivalent_command = format_command_line("git", &args);
    let upstream_display = format_fallback_upstream(&remote, &merge);

    Ok(ResolvedPullTarget {
        remote,
        merge,
        upstream_display,
        args,
        equivalent_command,
    })
}

fn resolve_configured_pull_target(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_name: &str,
    strategy: PullStrategy,
    config: &BranchPullConfig,
    expected_upstream_identity: Option<&str>,
) -> Result<ResolvedPullTarget, CommandError> {
    let (Some(remote), Some(merge)) = (config.remote.as_deref(), config.merge.as_deref()) else {
        return Err(CommandError::internal(format!(
            "Branch `{branch_name}` has no upstream branch configured."
        )));
    };

    let upstream_identity = encode_upstream_identity(remote, merge);
    if let Some(exp_upstream_identity) = expected_upstream_identity
        && upstream_identity != exp_upstream_identity
    {
        let current_upstream = resolve_upstream_display_name(runner, repo_path, remote, merge);
        return Err(CommandError::internal(format!(
            "Upstream for branch `{branch_name}` changed before pull started (current upstream: `{current_upstream}`)."
        )));
    }

    Ok(ResolvedPullTarget {
        remote: remote.to_vec(),
        merge: merge.to_vec(),
        upstream_display: resolve_upstream_display_name(runner, repo_path, remote, merge),
        args: strategy.args().iter().map(OsString::from).collect(),
        equivalent_command: strategy.equivalent_command().to_owned(),
    })
}

/// Variant of `run_pull` that also accepts an explicit remote/ref target when
/// the branch has no configured upstream yet (AC-045 after rejected first push).
pub(crate) fn run_pull_with_target(
    runner: &ProcessRunner,
    repo_path: &Path,
    strategy: PullStrategy,
    expected_branch_identity: Option<&str>,
    expected_upstream_identity: Option<&str>,
    explicit_target: Option<&PullExplicitTarget>,
) -> Result<PullResult, CommandError> {
    let CurrentHeadBranch::Branch {
        name: branch_name,
        raw_bytes: branch_bytes,
    } = read_current_head_branch(runner, repo_path)?
    else {
        return Err(CommandError::internal(
            "Cannot pull while HEAD is detached.",
        ));
    };

    let branch_identity = encode_bytes_hex(&branch_bytes);
    if let Some(exp_branch_identity) = expected_branch_identity
        && branch_identity != exp_branch_identity
    {
        return Err(CommandError::internal(format!(
            "Checked-out branch changed before pull started (current branch: `{branch_name}`)."
        )));
    }

    let (config, config_stdout) = read_pull_config(runner, repo_path, &branch_bytes)?;
    let resolved = match explicit_target {
        Some(target) => {
            resolve_explicit_pull_target(runner, repo_path, strategy, target, &config_stdout)?
        }
        None => resolve_configured_pull_target(
            runner,
            repo_path,
            &branch_name,
            strategy,
            &config,
            expected_upstream_identity,
        )?,
    };

    let upstream = if strategy == PullStrategy::Default && !config.has_strategy {
        fetch_and_check_divergence(
            runner,
            repo_path,
            &DivergencePreflightTarget {
                branch_name: &branch_name,
                branch_bytes: &branch_bytes,
                remote: &resolved.remote,
                merge: &resolved.merge,
                config_stdout: &config_stdout,
                equivalent_command: &resolved.equivalent_command,
                upstream_display_override: explicit_target
                    .is_some()
                    .then_some(resolved.upstream_display.as_str()),
            },
        )?
    } else {
        resolved.upstream_display
    };

    let before_status = read_working_copy_status(runner, repo_path).ok();
    let before_operation = before_status
        .as_ref()
        .map_or(RepositoryOperation::None, |status| status.operation);
    let before_had_conflicts = before_status
        .as_ref()
        .is_some_and(|status| status.entries.iter().any(|entry| entry.conflicted));

    let output = runner.run_git_output(repo_path, GitRunMode::Mutation, resolved.args)?;
    if output.success {
        return Ok(PullResult {
            branch: branch_name,
            upstream,
            command: resolved.equivalent_command,
            strategy,
            stopped_with_conflicts: false,
            operation: RepositoryOperation::None,
        });
    }

    if let Some(lock_path) = runner.detect_index_lock(repo_path) {
        return Err(CommandError::from_git_failure(
            resolved.equivalent_command,
            output.exit_code,
            &output.stdout,
            &output.stderr,
            FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            },
        ));
    }

    if before_operation == RepositoryOperation::None
        && !before_had_conflicts
        && let Ok(after_status) = read_working_copy_status(runner, repo_path)
        && after_status.entries.iter().any(|entry| entry.conflicted)
    {
        return Ok(PullResult {
            branch: branch_name,
            upstream,
            command: resolved.equivalent_command,
            strategy,
            stopped_with_conflicts: true,
            operation: after_status.operation,
        });
    }

    Err(CommandError::from_git_failure(
        resolved.equivalent_command,
        output.exit_code,
        &output.stdout,
        &output.stderr,
        FailureClass::Other,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::error::DivergentPullInfo;
    use crate::shell_env::{ExecutableKind, PathSource, ResolvedExecutables, ShellEnv};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    use tempfile::TempDir;

    fn real_git_runner() -> ProcessRunner {
        let env = ShellEnv::detect();
        assert!(env.executable(ExecutableKind::Git).is_some());
        ProcessRunner::new(Arc::new(env))
    }

    fn shell_single_quote(path: &Path) -> Vec<u8> {
        let mut out = Vec::from(b"'");
        for &byte in path.as_os_str().as_bytes() {
            if byte == b'\'' {
                out.extend_from_slice(b"'\\''");
            } else {
                out.push(byte);
            }
        }
        out.push(b'\'');
        out
    }

    fn isolated_git_runner(dir: &Path) -> ProcessRunner {
        let base_runner = real_git_runner();
        let real_git = base_runner
            .shell_env()
            .executable(ExecutableKind::Git)
            .expect("real git");
        let mut script = Vec::from(b"#!/bin/sh\n");
        script.extend_from_slice(b"export GIT_CONFIG_GLOBAL=/dev/null\n");
        script.extend_from_slice(b"export GIT_CONFIG_NOSYSTEM=1\n");
        script.extend_from_slice(b"exec ");
        script.extend_from_slice(&shell_single_quote(real_git));
        script.extend_from_slice(b" \"$@\"\n");

        let wrapper_git = dir.join("git-isolated.sh");
        fs::write(&wrapper_git, script).expect("write isolated git wrapper");
        let mut perms = fs::metadata(&wrapper_git).expect("stat").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&wrapper_git, perms).expect("chmod");

        ProcessRunner::new(Arc::new(ShellEnv::with_executables(
            base_runner.shell_env().path().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(wrapper_git),
                gh: None,
                paradev: None,
            },
        )))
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

    fn head_oid(runner: &ProcessRunner, dir: &Path) -> String {
        let out = runner
            .run_git(dir, GitRunMode::Read, ["rev-parse", "HEAD"])
            .expect("rev-parse HEAD");
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    fn ref_oid(runner: &ProcessRunner, dir: &Path, rev: &str) -> String {
        let out = runner
            .run_git(dir, GitRunMode::Read, ["rev-parse", rev])
            .expect("rev-parse ref");
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    fn parent_count(runner: &ProcessRunner, dir: &Path, rev: &str) -> usize {
        let out = runner
            .run_git(
                dir,
                GitRunMode::Read,
                ["rev-list", "--parents", "-n", "1", rev],
            )
            .expect("rev-list --parents");
        String::from_utf8_lossy(&out.stdout)
            .split_whitespace()
            .skip(1)
            .count()
    }

    fn install_editor_trap(runner: &ProcessRunner, repo_dir: &Path, marker_path: &Path) {
        let script_path = repo_dir.join(".git").join("editor-trap.sh");
        let script = format!("#!/bin/sh\ntouch '{}'\nexit 1\n", marker_path.display());
        fs::write(&script_path, script).expect("write editor trap");
        let mut perms = fs::metadata(&script_path).expect("stat").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script_path, perms).expect("chmod");
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["config", "core.editor", &script_path.to_string_lossy()],
            )
            .expect("configure core.editor trap");
    }

    fn setup_bare_and_two_clones(
        runner: &ProcessRunner,
        temp: &TempDir,
    ) -> (PathBuf, PathBuf, PathBuf) {
        let bare = temp.path().join("origin.git");
        let seed = temp.path().join("seed");
        let local = temp.path().join("local");

        fs::create_dir_all(&bare).expect("create bare dir");
        runner
            .run_git(
                &bare,
                GitRunMode::Mutation,
                ["init", "--bare", "-b", "main"],
            )
            .expect("init bare");

        fs::create_dir_all(&seed).expect("create seed dir");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("init seed");
        git_commit(runner, &seed, "shared.txt", "v1\n", "initial");
        runner
            .run_git(
                &seed,
                GitRunMode::Mutation,
                ["remote", "add", "origin", &bare.to_string_lossy()],
            )
            .expect("add origin");
        runner
            .run_git(
                &seed,
                GitRunMode::Mutation,
                ["push", "-u", "origin", "main"],
            )
            .expect("push initial");

        runner
            .run_git(
                temp.path(),
                GitRunMode::Mutation,
                ["clone", &bare.to_string_lossy(), &local.to_string_lossy()],
            )
            .expect("clone local");

        for repo in [&seed, &local] {
            runner
                .run_git(
                    repo,
                    GitRunMode::Mutation,
                    ["config", "user.name", "Canopy Test"],
                )
                .expect("set user.name");
            runner
                .run_git(
                    repo,
                    GitRunMode::Mutation,
                    ["config", "user.email", "test@example.com"],
                )
                .expect("set user.email");
            runner
                .run_git(
                    repo,
                    GitRunMode::Mutation,
                    ["config", "commit.gpgsign", "false"],
                )
                .expect("disable gpgsign");
        }

        (bare, seed, local)
    }

    #[test]
    fn parses_ahead_behind_counts_and_branch_pull_config() {
        assert_eq!(parse_ahead_behind_counts(b"2\t5\n"), Some((2, 5)));
        assert_eq!(parse_ahead_behind_counts(b"0 0\n"), Some((0, 0)));
        assert_eq!(parse_ahead_behind_counts(b"1\n"), None);
        assert_eq!(parse_ahead_behind_counts(b"1 2 3\n"), None);

        let raw_config = [
            b"branch.Topic.remote\norigin".as_slice(),
            b"branch.Topic.merge\nrefs/heads/Topic".as_slice(),
            b"branch.other.rebase\ntrue".as_slice(),
            b"branch.topic.rebase\ntrue".as_slice(),
        ]
        .join(&0_u8);
        let cfg = parse_branch_pull_config(&raw_config, b"Topic");
        assert_eq!(cfg.remote.as_deref(), Some(b"origin".as_slice()));
        assert_eq!(cfg.merge.as_deref(), Some(b"refs/heads/Topic".as_slice()));
        assert!(
            !cfg.has_strategy,
            "case-mismatched branch.topic.rebase must not match Topic"
        );

        // Valueless `pull.rebase` (boolean true in git config) sets has_strategy.
        let valueless = [
            b"branch.main.remote\norigin".as_slice(),
            b"branch.main.merge\nrefs/heads/main".as_slice(),
            b"pull.rebase".as_slice(),
        ]
        .join(&0_u8);
        let cfg_valueless = parse_branch_pull_config(&valueless, b"main");
        assert!(cfg_valueless.has_strategy);

        assert_eq!(
            format_fallback_upstream(b"origin", b"refs/heads/feat/one"),
            "origin/feat/one"
        );
        assert_eq!(format_fallback_upstream(b".", b"refs/heads/main"), "main");
    }

    #[test]
    fn read_pull_target_handles_available_no_upstream_detached_and_unborn() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let unborn = temp.path().join("unborn");
        fs::create_dir_all(&unborn).expect("create unborn");
        runner
            .run_git(&unborn, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("init unborn");
        assert_eq!(
            read_pull_target(&runner, &unborn).expect("read unborn target"),
            PullTarget::Unborn {
                branch: "main".to_owned()
            }
        );

        let (_bare, _seed, local) = setup_bare_and_two_clones(&runner, &temp);
        assert_eq!(
            read_pull_target(&runner, &local).expect("read available target"),
            PullTarget::Available {
                branch: "main".to_owned(),
                upstream: "origin/main".to_owned()
            }
        );

        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["checkout", "-b", "local-only"],
            )
            .expect("checkout local-only");
        assert_eq!(
            read_pull_target(&runner, &local).expect("read no-upstream target"),
            PullTarget::NoUpstream {
                branch: "local-only".to_owned()
            }
        );

        let oid = head_oid(&runner, &local);
        runner
            .run_git(&local, GitRunMode::Mutation, ["checkout", "--detach", &oid])
            .expect("detach HEAD");
        assert_eq!(
            read_pull_target(&runner, &local).expect("read detached target"),
            PullTarget::Detached
        );
    }

    #[test]
    fn fast_forward_pull_updates_head_with_repository_config() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_bare_and_two_clones(&runner, &temp);

        git_commit(&runner, &seed, "remote.txt", "new\n", "remote ahead");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote commit");
        let expected_oid = head_oid(&runner, &seed);

        let result = run_pull(&runner, &local, PullStrategy::Default, None, None)
            .expect("fast-forward pull");
        assert_eq!(
            result,
            PullResult {
                branch: "main".to_owned(),
                upstream: "origin/main".to_owned(),
                command: "git pull".to_owned(),
                strategy: PullStrategy::Default,
                stopped_with_conflicts: false,
                operation: RepositoryOperation::None,
            }
        );
        assert_eq!(head_oid(&runner, &local), expected_oid);
    }

    #[test]
    fn divergent_pull_without_strategy_fetches_classifies_and_runs_no_pull() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_bare_and_two_clones(&runner, &temp);

        git_commit(&runner, &seed, "remote.txt", "remote\n", "remote commit");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote commit");
        let remote_oid = head_oid(&runner, &seed);

        git_commit(&runner, &local, "local.txt", "local\n", "local commit");
        let local_before = head_oid(&runner, &local);

        let err = run_pull(&runner, &local, PullStrategy::Default, None, None)
            .expect_err("divergent pull without strategy must fail with classification");
        assert_eq!(
            err.failure_class,
            FailureClass::DivergentPullWithoutStrategy(Box::new(DivergentPullInfo {
                branch: "main".to_owned(),
                branch_identity: encode_bytes_hex(b"main"),
                upstream: "origin/main".to_owned(),
                upstream_identity: encode_upstream_identity(b"origin", b"refs/heads/main"),
                ahead: 1,
                behind: 1,
            }))
        );
        assert_eq!(err.command.as_deref(), Some("git pull"));
        assert_eq!(
            ref_oid(&runner, &local, "refs/remotes/origin/main"),
            remote_oid,
            "Spec D8 requires fetching the upstream remote before divergence detection"
        );
        assert_eq!(
            head_oid(&runner, &local),
            local_before,
            "No pull must run when strategy is unconfigured"
        );
        assert_eq!(
            read_working_copy_status(&runner, &local)
                .expect("status")
                .operation,
            RepositoryOperation::None
        );
    }

    #[test]
    fn divergent_pull_runs_plain_pull_when_pull_strategy_is_configured() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_bare_and_two_clones(&runner, &temp);

        git_commit(&runner, &seed, "remote.txt", "remote\n", "remote commit");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote commit");
        let remote_oid = head_oid(&runner, &seed);

        git_commit(&runner, &local, "local.txt", "local\n", "local commit");

        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "pull.rebase", "true"],
            )
            .expect("set pull.rebase=true");

        let rebase_result = run_pull(&runner, &local, PullStrategy::Default, None, None)
            .expect("pull.rebase=true runs pull");
        assert!(!rebase_result.stopped_with_conflicts);
        assert_eq!(rebase_result.command, "git pull");
        assert_eq!(parent_count(&runner, &local, "HEAD"), 1);
        assert_eq!(ref_oid(&runner, &local, "HEAD~1"), remote_oid);

        // Now diverge again and configure `branch.main.rebase = false` (merge) with editor trap.
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "--unset", "pull.rebase"],
            )
            .expect("unset pull.rebase");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "branch.main.rebase", "false"],
            )
            .expect("set branch.main.rebase=false");
        let editor_marker = temp.path().join("editor-invoked-default-merge");
        install_editor_trap(&runner, &local, &editor_marker);

        git_commit(&runner, &seed, "remote2.txt", "r2\n", "remote two");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote two");
        git_commit(&runner, &local, "local2.txt", "l2\n", "local two");

        let merge_result = run_pull(&runner, &local, PullStrategy::Default, None, None)
            .expect("branch.main.rebase=false runs merge pull without editor");
        assert!(!merge_result.stopped_with_conflicts);
        assert_eq!(parent_count(&runner, &local, "HEAD"), 2);
        assert!(!editor_marker.exists(), "git pull must not open an editor");

        // Now diverge again and set `pull.ff = only` -> plain `git pull` runs and fails with Other.
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "--unset", "branch.main.rebase"],
            )
            .expect("unset branch.main.rebase");
        runner
            .run_git(&local, GitRunMode::Mutation, ["config", "pull.ff", "only"])
            .expect("set pull.ff=only");
        git_commit(&runner, &seed, "remote3.txt", "r3\n", "remote three");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote three");
        git_commit(&runner, &local, "local3.txt", "l3\n", "local three");

        let ff_err = run_pull(&runner, &local, PullStrategy::Default, None, None)
            .expect_err("pull.ff=only must run plain pull and refuse non-ff");
        assert_eq!(ff_err.failure_class, FailureClass::Other);
        assert_eq!(ff_err.command.as_deref(), Some("git pull"));
    }

    #[test]
    fn explicit_pull_with_rebase_and_merge_do_not_modify_repository_config() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_bare_and_two_clones(&runner, &temp);

        // Diverge once and run PullStrategy::Rebase.
        git_commit(&runner, &seed, "remote.txt", "remote\n", "remote one");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote one");
        let remote_one = head_oid(&runner, &seed);
        git_commit(&runner, &local, "local.txt", "local\n", "local one");

        let rebase_res = run_pull(&runner, &local, PullStrategy::Rebase, None, None)
            .expect("pull --rebase succeeds");
        assert_eq!(rebase_res.command, "git pull --rebase");
        assert_eq!(rebase_res.strategy, PullStrategy::Rebase);
        assert!(!rebase_res.stopped_with_conflicts);
        assert_eq!(parent_count(&runner, &local, "HEAD"), 1);
        assert_eq!(ref_oid(&runner, &local, "HEAD~1"), remote_one);

        let (cfg_after_rebase, _) =
            read_pull_config(&runner, &local, b"main").expect("read config after rebase");
        assert!(
            !cfg_after_rebase.has_strategy,
            "Pull with rebase must not modify repository pull config"
        );

        // Diverge again and run PullStrategy::Merge with an editor trap installed.
        let editor_marker = temp.path().join("editor-invoked-explicit-merge");
        install_editor_trap(&runner, &local, &editor_marker);
        git_commit(&runner, &seed, "remote2.txt", "r2\n", "remote two");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote two");
        git_commit(&runner, &local, "local2.txt", "l2\n", "local two");

        let merge_res = run_pull(&runner, &local, PullStrategy::Merge, None, None)
            .expect("pull --no-rebase succeeds");
        assert_eq!(merge_res.command, "git pull --no-rebase");
        assert_eq!(merge_res.strategy, PullStrategy::Merge);
        assert!(!merge_res.stopped_with_conflicts);
        assert_eq!(parent_count(&runner, &local, "HEAD"), 2);
        assert!(
            !editor_marker.exists(),
            "git pull --no-rebase must not open an editor"
        );

        let (cfg_after_merge, _) =
            read_pull_config(&runner, &local, b"main").expect("read config after merge");
        assert!(
            !cfg_after_merge.has_strategy,
            "Pull with merge must not modify repository pull config"
        );
    }

    #[test]
    fn pull_stopping_on_conflicts_leaves_git_operation_in_progress() {
        // 1. Merge conflict leaves Merge operation in progress.
        let temp_merge = TempDir::new().expect("temp dir merge");
        let runner_merge = isolated_git_runner(temp_merge.path());
        let (_bare_m, seed_m, local_m) = setup_bare_and_two_clones(&runner_merge, &temp_merge);
        git_commit(
            &runner_merge,
            &seed_m,
            "shared.txt",
            "remote-edit\n",
            "remote conflict",
        );
        runner_merge
            .run_git(&seed_m, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote conflict");
        git_commit(
            &runner_merge,
            &local_m,
            "shared.txt",
            "local-edit\n",
            "local conflict",
        );

        let merge_res = run_pull(&runner_merge, &local_m, PullStrategy::Merge, None, None)
            .expect("conflict returns result");
        assert!(merge_res.stopped_with_conflicts);
        assert_eq!(merge_res.operation, RepositoryOperation::Merge);
        let merge_status = read_working_copy_status(&runner_merge, &local_m).expect("status");
        assert_eq!(merge_status.operation, RepositoryOperation::Merge);
        assert!(merge_status.entries.iter().any(|entry| entry.conflicted));

        // 2. Rebase conflict leaves Rebase operation in progress.
        let temp_rebase = TempDir::new().expect("temp dir rebase");
        let runner_rebase = isolated_git_runner(temp_rebase.path());
        let (_bare_r, seed_r, local_r) = setup_bare_and_two_clones(&runner_rebase, &temp_rebase);
        git_commit(
            &runner_rebase,
            &seed_r,
            "shared.txt",
            "remote-edit\n",
            "remote conflict",
        );
        runner_rebase
            .run_git(&seed_r, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote conflict");
        git_commit(
            &runner_rebase,
            &local_r,
            "shared.txt",
            "local-edit\n",
            "local conflict",
        );

        let rebase_res = run_pull(&runner_rebase, &local_r, PullStrategy::Rebase, None, None)
            .expect("rebase conflict returns result");
        assert!(rebase_res.stopped_with_conflicts);
        assert_eq!(rebase_res.operation, RepositoryOperation::Rebase);
        let rebase_status = read_working_copy_status(&runner_rebase, &local_r).expect("status");
        assert_eq!(rebase_status.operation, RepositoryOperation::Rebase);
        assert!(rebase_status.entries.iter().any(|entry| entry.conflicted));
    }

    #[test]
    fn pull_against_gone_remote_ends_promptly_with_command_and_git_error() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (bare, _seed, local) = setup_bare_and_two_clones(&runner, &temp);
        fs::remove_dir_all(&bare).expect("delete bare remote");

        let started = Instant::now();
        let err = run_pull(&runner, &local, PullStrategy::Default, None, None)
            .expect_err("pull against gone remote must fail");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(err.command.as_deref(), Some("git pull"));
        assert_eq!(err.failure_class, FailureClass::Other);
        assert_ne!(err.message.trim(), "");
        assert_ne!(err.output.trim(), "");
    }

    #[test]
    fn pull_preflight_cancels_when_branch_or_upstream_changed() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_bare_and_two_clones(&runner, &temp);

        git_commit(&runner, &seed, "remote.txt", "r\n", "remote ahead");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote ahead");
        let remote_oid = head_oid(&runner, &seed);
        let tracking_before = ref_oid(&runner, &local, "refs/remotes/origin/main");
        let head_before = head_oid(&runner, &local);

        let branch_err = run_pull(
            &runner,
            &local,
            PullStrategy::Default,
            Some(&encode_bytes_hex(b"other-branch")),
            Some(&encode_upstream_identity(b"origin", b"refs/heads/main")),
        )
        .expect_err("branch mismatch must cancel before fetching");
        assert_eq!(branch_err.failure_class, FailureClass::Other);
        assert!(branch_err.message.contains("Checked-out branch changed"));
        assert_ne!(
            ref_oid(&runner, &local, "refs/remotes/origin/main"),
            remote_oid
        );
        assert_eq!(
            ref_oid(&runner, &local, "refs/remotes/origin/main"),
            tracking_before
        );
        assert_eq!(head_oid(&runner, &local), head_before);

        let upstream_err = run_pull(
            &runner,
            &local,
            PullStrategy::Rebase,
            Some(&encode_bytes_hex(b"main")),
            Some(&encode_upstream_identity(b"origin", b"refs/heads/other")),
        )
        .expect_err("upstream mismatch must cancel before pulling");
        assert!(
            upstream_err
                .message
                .contains("Upstream for branch `main` changed")
        );
        assert_eq!(head_oid(&runner, &local), head_before);
    }

    #[test]
    fn non_utf8_branch_collision_is_blocked_by_lossless_branch_identity() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_bare_and_two_clones(&runner, &temp);

        git_commit(&runner, &seed, "r.txt", "r\n", "remote advance");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote");
        let head_b = head_oid(&runner, &local);

        // Construct two distinct non-UTF-8 branch identities whose lossy UTF-8 display
        // names collide (`topic-\u{FFFD}`) using packed-refs + HEAD + config so APFS filename
        // restrictions do not apply.
        let mut packed_refs = head_b.as_bytes().to_vec();
        packed_refs.extend_from_slice(b" refs/heads/topic-\x80\n");
        packed_refs.extend_from_slice(head_b.as_bytes());
        packed_refs.extend_from_slice(b" refs/heads/topic-\xff\n");
        fs::write(local.join(".git/packed-refs"), &packed_refs).expect("write packed-refs");
        fs::write(local.join(".git/HEAD"), b"ref: refs/heads/topic-\xff\n").expect("write HEAD");

        let mut git_config = fs::read(local.join(".git/config")).expect("read .git/config");
        git_config.extend_from_slice(
            b"\n[branch \"topic-\xff\"]\n\tremote = origin\n\tmerge = refs/heads/main\n",
        );
        fs::write(local.join(".git/config"), &git_config).expect("write .git/config");

        assert_ne!(
            encode_bytes_hex(b"topic-\x80"),
            encode_bytes_hex(b"topic-\xff")
        );
        let err = run_pull(
            &runner,
            &local,
            PullStrategy::Merge,
            Some(&encode_bytes_hex(b"topic-\x80")),
            Some(&encode_upstream_identity(b"origin", b"refs/heads/main")),
        )
        .expect_err("colliding lossy UTF-8 branch names must still mismatch by raw bytes");
        assert!(err.message.contains("Checked-out branch changed"));
        assert_eq!(head_oid(&runner, &local), head_b);
    }

    #[test]
    fn divergence_prefetch_preserves_tags_under_prune_and_refuses_unsafe_refspec() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_bare_and_two_clones(&runner, &temp);

        git_commit(&runner, &seed, "remote.txt", "r\n", "remote diverge");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote diverge");
        git_commit(&runner, &local, "local.txt", "l\n", "local diverge");

        runner
            .run_git(&local, GitRunMode::Mutation, ["tag", "local-only-tag"])
            .expect("create local tag");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "fetch.prune", "true"],
            )
            .expect("enable fetch.prune");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "fetch.pruneTags", "true"],
            )
            .expect("enable fetch.pruneTags");

        let div_err = run_pull(&runner, &local, PullStrategy::Default, None, None)
            .expect_err("divergent pull classifies cleanly");
        assert!(matches!(
            div_err.failure_class,
            FailureClass::DivergentPullWithoutStrategy(_)
        ));
        let tag_check = runner
            .run_git_output(
                &local,
                GitRunMode::Read,
                [
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    "refs/tags/local-only-tag",
                ],
            )
            .expect("check local tag");
        assert!(
            tag_check.success,
            "fetch.pruneTags must not prune local tags during preflight"
        );

        // Unsafe refspec targeting refs/heads/ must be refused before fetching.
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                [
                    "config",
                    "--add",
                    "remote.origin.fetch",
                    "+refs/heads/*:refs/heads/*",
                ],
            )
            .expect("add unsafe fetch refspec");
        let safety_err = run_pull(&runner, &local, PullStrategy::Default, None, None)
            .expect_err("unsafe remote.origin.fetch must be refused");
        assert_eq!(safety_err.failure_class, FailureClass::Other);
        assert!(safety_err.message.contains("outside `refs/remotes/`"));
    }

    #[test]
    fn configured_rebase_pull_skips_separate_fetch_and_preserves_fork_point() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_bare_and_two_clones(&runner, &temp);

        // Push remote commit R2 touching `shared.txt`, fetch into `local`, and commit L1 on top.
        git_commit(&runner, &seed, "shared.txt", "v2\n", "remote r2");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push r2");
        runner
            .run_git(&local, GitRunMode::Mutation, ["pull"])
            .expect("sync local to r2");
        git_commit(&runner, &local, "local.txt", "mine\n", "local work");

        // Rewind `origin/main` in `seed` replacing R2 with conflicting content `"v2-rewritten\n"`.
        runner
            .run_git(&seed, GitRunMode::Mutation, ["reset", "--hard", "HEAD~1"])
            .expect("rewind seed before r2");
        git_commit(
            &runner,
            &seed,
            "shared.txt",
            "v2-rewritten\n",
            "rewritten r2",
        );
        runner
            .run_git(
                &seed,
                GitRunMode::Mutation,
                ["push", "--force", "origin", "main"],
            )
            .expect("force-push rewritten upstream");

        // Disable reflogs in `local` so only pre-fetch `refs/remotes/origin/main` retains R2 as fork point.
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "core.logAllRefUpdates", "false"],
            )
            .expect("disable reflogs");
        let logs_dir = local.join(".git/logs");
        if logs_dir.exists() {
            fs::remove_dir_all(&logs_dir).expect("remove reflog files");
        }
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "pull.rebase", "true"],
            )
            .expect("enable pull.rebase");

        let res = run_pull(&runner, &local, PullStrategy::Default, None, None)
            .expect("direct pull.rebase uses pre-fetch fork point and drops rewritten r2");
        assert!(!res.stopped_with_conflicts);
        assert_eq!(
            fs::read_to_string(local.join("shared.txt")).expect("read shared.txt"),
            "v2-rewritten\n"
        );
        assert_eq!(
            fs::read_to_string(local.join("local.txt")).expect("read local.txt"),
            "mine\n"
        );
    }

    #[test]
    fn failed_pre_merge_commit_hook_without_conflicts_returns_error() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_bare_and_two_clones(&runner, &temp);

        git_commit(
            &runner,
            &seed,
            "remote.txt",
            "r\n",
            "remote non-conflicting",
        );
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote");
        git_commit(&runner, &local, "local.txt", "l\n", "local non-conflicting");

        let hooks_dir = local.join(".git/hooks");
        fs::create_dir_all(&hooks_dir).expect("create hooks dir");
        let hook_path = hooks_dir.join("pre-merge-commit");
        fs::write(
            &hook_path,
            "#!/bin/sh\necho 'hook denied merge' >&2\nexit 1\n",
        )
        .expect("write hook");
        let mut perms = fs::metadata(&hook_path)
            .expect("hook metadata")
            .permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&hook_path, perms).expect("chmod +x hook");

        let err = run_pull(&runner, &local, PullStrategy::Merge, None, None)
            .expect_err("hook failure without conflicts must return error");
        assert_eq!(err.command.as_deref(), Some("git pull --no-rebase"));
        assert_eq!(err.failure_class, FailureClass::Other);
        assert!(err.output.contains("hook denied merge"));
    }

    #[test]
    fn divergent_single_branch_clone_falls_back_to_fetch_head_without_pull() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_bare_and_two_clones(&runner, &temp);

        // Create and push an upstream branch `feature` that `local` is NOT tracking in its fetch refspec.
        runner
            .run_git(&seed, GitRunMode::Mutation, ["checkout", "-b", "feature"])
            .expect("create feature on seed");
        git_commit(&runner, &seed, "feature.txt", "f\n", "feature commit");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "feature"])
            .expect("push feature");

        // Restrict `local` to single-branch fetch for `main`, while pointing `branch.main.merge` at `feature`.
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                [
                    "config",
                    "remote.origin.fetch",
                    "+refs/heads/main:refs/remotes/origin/main",
                ],
            )
            .expect("restrict fetch refspec to main");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "branch.main.merge", "refs/heads/feature"],
            )
            .expect("track refs/heads/feature");
        git_commit(&runner, &local, "local.txt", "l\n", "local diverge");
        let head_before = head_oid(&runner, &local);

        let err = run_pull(&runner, &local, PullStrategy::Default, None, None)
            .expect_err("single-branch fallback should detect divergence via FETCH_HEAD");
        assert_eq!(
            err.failure_class,
            FailureClass::DivergentPullWithoutStrategy(Box::new(DivergentPullInfo {
                branch: "main".to_owned(),
                branch_identity: encode_bytes_hex(b"main"),
                upstream: "origin/feature".to_owned(),
                upstream_identity: encode_upstream_identity(b"origin", b"refs/heads/feature"),
                ahead: 1,
                behind: 1,
            }))
        );
        assert_eq!(head_oid(&runner, &local), head_before);
    }

    #[test]
    fn deleted_upstream_with_fetch_prune_and_refspec_merge_ref_fail_safely() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_bare_and_two_clones(&runner, &temp);

        // Diverge branch `topic` against `origin/topic`, then delete `topic` on remote while
        // `fetch.prune = true` in `local`. Non-pruning preflight must still verify live remote ref.
        runner
            .run_git(&seed, GitRunMode::Mutation, ["checkout", "-b", "topic"])
            .expect("create topic in seed");
        git_commit(&runner, &seed, "t1.txt", "1\n", "topic seed 1");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "topic"])
            .expect("push topic");

        runner
            .run_git(&local, GitRunMode::Mutation, ["fetch", "origin"])
            .expect("fetch topic");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["checkout", "-b", "topic", "origin/topic"],
            )
            .expect("checkout topic");
        git_commit(&runner, &local, "local.txt", "l\n", "local diverge");

        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", ":topic"])
            .expect("delete remote topic");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "fetch.prune", "true"],
            )
            .expect("set fetch.prune");

        let deleted_err = run_pull(&runner, &local, PullStrategy::Default, None, None)
            .expect_err("deleted upstream must fail without offering divergent strategy");
        assert_eq!(deleted_err.failure_class, FailureClass::Other);
        assert_eq!(deleted_err.command.as_deref(), Some("git pull"));
        assert!(
            runner
                .run_git_output(
                    &local,
                    GitRunMode::Read,
                    [
                        "rev-parse",
                        "--verify",
                        "--quiet",
                        "refs/remotes/origin/topic"
                    ],
                )
                .expect("verify tracking ref")
                .success,
            "preflight fetch must remain non-pruning"
        );

        // Malformed `branch.<name>.merge` containing `:dst` refspec must be refused before fetch.
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                [
                    "config",
                    "branch.topic.merge",
                    "+refs/heads/main:refs/heads/hijack",
                ],
            )
            .expect("set malformed merge refspec");
        let hijack_err = run_pull(&runner, &local, PullStrategy::Default, None, None)
            .expect_err("refspec in branch.merge must be refused");
        assert_eq!(hijack_err.failure_class, FailureClass::Other);
        assert!(hijack_err.message.contains("safe single source reference"));
        assert!(
            !runner
                .run_git_output(
                    &local,
                    GitRunMode::Read,
                    ["rev-parse", "--verify", "--quiet", "refs/heads/hijack"],
                )
                .expect("verify hijack absent")
                .success
        );
    }

    #[test]
    fn explicit_target_pull_handles_fast_forward_and_divergent_without_upstream() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_bare_and_two_clones(&runner, &temp);

        runner
            .run_git(&seed, GitRunMode::Mutation, ["checkout", "-b", "feat/coll"])
            .expect("checkout feat/coll on seed");
        git_commit(&runner, &seed, "seed1.txt", "s1\n", "seed commit 1");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "feat/coll"])
            .expect("push feat/coll");

        // Local branch of same name without upstream configured.
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["checkout", "-b", "feat/coll"],
            )
            .expect("checkout feat/coll locally");

        let explicit = PullExplicitTarget {
            remote_identity: encode_bytes_hex(b"origin"),
            merge_identity: encode_bytes_hex(b"refs/heads/feat/coll"),
        };
        let branch_id = encode_bytes_hex(b"feat/coll");

        let ff = run_pull_with_target(
            &runner,
            &local,
            PullStrategy::Default,
            Some(&branch_id),
            None,
            Some(&explicit),
        )
        .expect("explicit fast-forward pull succeeds");
        assert_eq!(ff.upstream, "origin/feat/coll");
        assert_eq!(ff.command, "git pull -- origin refs/heads/feat/coll");

        // Now diverge both sides and verify DivergentPullWithoutStrategy + one-shot Rebase.
        git_commit(&runner, &seed, "seed2.txt", "s2\n", "seed commit 2");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "feat/coll"])
            .expect("push seed commit 2");
        git_commit(&runner, &local, "local1.txt", "l1\n", "local commit 1");

        let div_err = run_pull_with_target(
            &runner,
            &local,
            PullStrategy::Default,
            Some(&branch_id),
            None,
            Some(&explicit),
        )
        .expect_err("divergent explicit pull without strategy stops");
        assert!(matches!(
            div_err.failure_class,
            FailureClass::DivergentPullWithoutStrategy(_)
        ));
        assert_eq!(
            div_err.command.as_deref(),
            Some("git pull -- origin refs/heads/feat/coll")
        );

        let rebased = run_pull_with_target(
            &runner,
            &local,
            PullStrategy::Rebase,
            Some(&branch_id),
            None,
            Some(&explicit),
        )
        .expect("explicit rebase pull succeeds");
        assert_eq!(
            rebased.command,
            "git pull --rebase -- origin refs/heads/feat/coll"
        );
        assert!(local.join("seed2.txt").exists());
        assert!(local.join("local1.txt").exists());

        // Even if another upstream was configured later, explicit target divergence
        // keeps showing the explicit target display name instead of `@{upstream}`.
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "branch.feat/coll.remote", "origin"],
            )
            .expect("set remote");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "branch.feat/coll.merge", "refs/heads/main"],
            )
            .expect("set different merge");
        git_commit(&runner, &seed, "seed3.txt", "s3\n", "seed commit 3");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "feat/coll"])
            .expect("push seed commit 3");
        git_commit(&runner, &local, "local2.txt", "l2\n", "local commit 2");
        let explicit_div = run_pull_with_target(
            &runner,
            &local,
            PullStrategy::Default,
            Some(&branch_id),
            None,
            Some(&explicit),
        )
        .expect_err("explicit target still stops on divergence");
        assert!(explicit_div.message.contains("`origin/feat/coll`"));
    }
}
