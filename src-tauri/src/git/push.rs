use std::ffi::{OsStr, OsString};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass, PushRejectedInfo, format_command_line};
use crate::git::fetch::{parse_remotes_list, validate_remote_fetch_config};
use crate::git::pull::{
    format_fallback_upstream, parse_ahead_behind_counts, parse_branch_pull_config,
};
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::repositories::registry::RepositoryId;

/// Remote option presented when pushing a branch without an upstream and
/// multiple remotes are configured (AC-074).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PushRemoteOption {
    pub name: String,
    pub identity: String,
}

/// Availability and target resolution for Push on the checked-out branch
/// (AC-043, AC-044, AC-074, AC-075).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PushTarget {
    #[serde(rename_all = "camelCase")]
    Upstream {
        branch: String,
        branch_identity: String,
        remote: String,
        upstream: String,
        upstream_identity: String,
    },
    #[serde(rename_all = "camelCase")]
    SingleRemote {
        branch: String,
        branch_identity: String,
        remote: String,
        remote_identity: String,
    },
    #[serde(rename_all = "camelCase")]
    MultipleRemotes {
        branch: String,
        branch_identity: String,
        remotes: Vec<PushRemoteOption>,
        default_remote_identity: String,
    },
    NoRemote,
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

/// Push availability snapshot for an open repository tab.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryPushTarget {
    pub repository_id: RepositoryId,
    pub target: PushTarget,
}

/// Mode requested for pushing the current branch (AC-043, AC-044, AC-074, AC-084).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PushMode {
    Default,
    #[serde(rename_all = "camelCase")]
    SetUpstream {
        remote_identity: String,
        expected_branch_identity: String,
    },
    #[serde(rename_all = "camelCase")]
    ForceWithLease {
        expected_branch_identity: String,
        remote_identity: String,
        dst_ref_identity: String,
        expected_remote_oid: String,
        set_upstream: bool,
    },
}

impl PushMode {
    pub(crate) const fn operation_name(&self) -> &'static str {
        match self {
            Self::Default | Self::SetUpstream { .. } => "push",
            Self::ForceWithLease { .. } => "force push with lease",
        }
    }
}

/// Outcome of a successful push command (AC-043, AC-044, AC-074, AC-084).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PushResult {
    pub branch: String,
    pub remote: String,
    pub upstream: String,
    pub command: String,
    pub set_upstream: bool,
    pub forced_with_lease: bool,
}

enum CurrentHeadBranch {
    Branch { name: String, raw_bytes: Vec<u8> },
    Detached,
}

struct ResolvedPushPlan {
    remote_bytes: Vec<u8>,
    dst_ref_bytes: Vec<u8>,
    set_upstream: bool,
    has_upstream: bool,
    force_lease_oid: Option<String>,
}

fn encode_bytes_hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn decode_bytes_hex(hex: &str) -> Option<Vec<u8>> {
    let bytes = hex.as_bytes();
    let (pairs, remainder) = bytes.as_chunks::<2>();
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

const fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn encode_upstream_identity(remote: &[u8], merge: &[u8]) -> String {
    format!("{}:{}", encode_bytes_hex(remote), encode_bytes_hex(merge))
}

fn is_valid_oid_hex(oid: &str) -> bool {
    let len = oid.len();
    (len == 40 || len == 64) && oid.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn validate_and_normalize_dst_ref(raw_ref: &[u8]) -> Result<Vec<u8>, CommandError> {
    let invalid_bytes = raw_ref.is_empty()
        || raw_ref.starts_with(b"+")
        || raw_ref.starts_with(b"^")
        || raw_ref.starts_with(b"-")
        || raw_ref.ends_with(b"/")
        || raw_ref.ends_with(b".lock")
        || raw_ref
            .windows(2)
            .any(|pair| pair == b".." || pair == b"//")
        || raw_ref.iter().any(|&byte| {
            byte == 0
                || byte == b':'
                || byte == b'*'
                || byte == b'?'
                || byte == b'['
                || byte == b'~'
                || byte == b'^'
                || byte == b'\\'
                || byte <= 0x20
                || byte == 0x7f
        });
    if invalid_bytes {
        return Err(CommandError::internal(format!(
            "Refused push because target ref `{}` is invalid.",
            String::from_utf8_lossy(raw_ref)
        )));
    }

    if raw_ref.starts_with(b"refs/") {
        if !raw_ref.starts_with(b"refs/heads/") || raw_ref.len() <= b"refs/heads/".len() {
            return Err(CommandError::internal(format!(
                "Refused push because target ref `{}` is outside `refs/heads/`.",
                String::from_utf8_lossy(raw_ref)
            )));
        }
        return Ok(raw_ref.to_vec());
    }

    let mut normalized = Vec::with_capacity(b"refs/heads/".len() + raw_ref.len());
    normalized.extend_from_slice(b"refs/heads/");
    normalized.extend_from_slice(raw_ref);
    Ok(normalized)
}

fn read_remotes(runner: &ProcessRunner, repo_path: &Path) -> Result<Vec<Vec<u8>>, CommandError> {
    let output = runner.run_git(repo_path, GitRunMode::Read, ["remote"])?;
    parse_remotes_list(&output.stdout)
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

fn read_git_config_list(runner: &ProcessRunner, repo_path: &Path) -> Result<Vec<u8>, CommandError> {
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
    Ok(output.stdout)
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

fn select_default_remote_identity(remotes: &[Vec<u8>]) -> Option<String> {
    remotes
        .iter()
        .find(|remote| remote.as_slice() == b"origin")
        .or_else(|| remotes.first())
        .map(|remote| encode_bytes_hex(remote))
}

/// Reads whether Push is available for the currently checked-out branch and
/// whether an upstream or remote choice is needed (AC-043, AC-044, AC-074, AC-075).
pub(crate) fn read_push_target(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<PushTarget, CommandError> {
    let remotes = read_remotes(runner, repo_path)?;
    let head = read_current_head_branch(runner, repo_path)?;
    let CurrentHeadBranch::Branch { name, raw_bytes } = head else {
        return Ok(if remotes.is_empty() {
            PushTarget::NoRemote
        } else {
            PushTarget::Detached
        });
    };

    let config_stdout = read_git_config_list(runner, repo_path)?;
    let config = parse_branch_pull_config(&config_stdout, &raw_bytes);
    let has_upstream = config.remote.is_some() && config.merge.is_some();

    if !has_head_commit(runner, repo_path)? {
        return Ok(if remotes.is_empty() && !has_upstream {
            PushTarget::NoRemote
        } else {
            PushTarget::Unborn { branch: name }
        });
    }

    if let (Some(remote), Some(merge)) = (config.remote.as_deref(), config.merge.as_deref()) {
        let upstream = resolve_upstream_display_name(runner, repo_path, remote, merge);
        return Ok(PushTarget::Upstream {
            branch: name,
            branch_identity: encode_bytes_hex(&raw_bytes),
            remote: String::from_utf8_lossy(remote).into_owned(),
            upstream,
            upstream_identity: encode_upstream_identity(remote, merge),
        });
    }

    if remotes.is_empty() {
        return Ok(PushTarget::NoRemote);
    }

    let branch_identity = encode_bytes_hex(&raw_bytes);
    if remotes.len() == 1 {
        let remote = &remotes[0];
        return Ok(PushTarget::SingleRemote {
            branch: name,
            branch_identity,
            remote: String::from_utf8_lossy(remote).into_owned(),
            remote_identity: encode_bytes_hex(remote),
        });
    }

    let default_remote_identity = select_default_remote_identity(&remotes).unwrap_or_default();
    let options = remotes
        .into_iter()
        .map(|remote| PushRemoteOption {
            name: String::from_utf8_lossy(&remote).into_owned(),
            identity: encode_bytes_hex(&remote),
        })
        .collect();

    Ok(PushTarget::MultipleRemotes {
        branch: name,
        branch_identity,
        remotes: options,
        default_remote_identity,
    })
}

/// Parses `git push --porcelain` stdout to determine whether the pushed branch
/// ref update (`<from>:<to>`) was flagged as rejected (`!`) without matching
/// localized git stderr text (D8).
#[must_use]
pub(crate) fn parse_push_porcelain_rejected_ref(stdout: &[u8], expected_dst_ref: &[u8]) -> bool {
    for raw_line in stdout.split(|&byte| byte == b'\n') {
        let line = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
        let Some(rest) = line.strip_prefix(b"!\t") else {
            continue;
        };
        let ref_pair = match rest.iter().position(|&byte| byte == b'\t') {
            Some(pos) => &rest[..pos],
            None => rest,
        };
        let Some(colon_pos) = ref_pair.iter().position(|&byte| byte == b':') else {
            continue;
        };
        let from_ref = &ref_pair[..colon_pos];
        let to_ref = &ref_pair[colon_pos + 1..];
        if !from_ref.is_empty() && from_ref != b"(delete)" && to_ref == expected_dst_ref {
            return true;
        }
    }
    false
}

fn find_remote_by_identity(remotes: &[Vec<u8>], remote_identity: &str) -> Option<Vec<u8>> {
    remotes
        .iter()
        .find(|remote| encode_bytes_hex(remote) == remote_identity)
        .cloned()
}

fn resolve_default_push(
    branch_bytes: &[u8],
    remotes: &[Vec<u8>],
    configured_remote: Option<&[u8]>,
    configured_merge: Option<&[u8]>,
) -> Result<ResolvedPushPlan, CommandError> {
    if let (Some(remote), Some(merge)) = (configured_remote, configured_merge) {
        let dst_ref_bytes = validate_and_normalize_dst_ref(merge)?;
        return Ok(ResolvedPushPlan {
            remote_bytes: remote.to_vec(),
            dst_ref_bytes,
            set_upstream: false,
            has_upstream: true,
            force_lease_oid: None,
        });
    }
    if remotes.is_empty() {
        return Err(CommandError::internal("No remote is configured."));
    }
    if remotes.len() == 1 {
        let dst_ref_bytes = validate_and_normalize_dst_ref(branch_bytes)?;
        return Ok(ResolvedPushPlan {
            remote_bytes: remotes[0].clone(),
            dst_ref_bytes,
            set_upstream: true,
            has_upstream: false,
            force_lease_oid: None,
        });
    }
    Err(CommandError::internal(
        "Multiple remotes are configured; choose a remote to push to.",
    ))
}

fn resolve_set_upstream_push(
    branch_name: &str,
    branch_bytes: &[u8],
    remotes: &[Vec<u8>],
    configured_remote: Option<&[u8]>,
    configured_merge: Option<&[u8]>,
    remote_identity: &str,
    expected_branch_identity: &str,
) -> Result<ResolvedPushPlan, CommandError> {
    if encode_bytes_hex(branch_bytes) != expected_branch_identity {
        return Err(CommandError::internal(format!(
            "Checked-out branch changed before push started (current branch: `{branch_name}`)."
        )));
    }
    if configured_remote.is_some() && configured_merge.is_some() {
        return Err(CommandError::internal(format!(
            "Branch `{branch_name}` already has an upstream configured."
        )));
    }
    let Some(remote_bytes) = find_remote_by_identity(remotes, remote_identity) else {
        return Err(CommandError::internal(
            "Selected remote is no longer configured.",
        ));
    };
    let dst_ref_bytes = validate_and_normalize_dst_ref(branch_bytes)?;
    Ok(ResolvedPushPlan {
        remote_bytes,
        dst_ref_bytes,
        set_upstream: true,
        has_upstream: false,
        force_lease_oid: None,
    })
}

#[expect(
    clippy::too_many_arguments,
    reason = "verifies branch, remote, target ref, and expected remote commit OID identities together"
)]
fn resolve_force_with_lease_push(
    branch_name: &str,
    branch_bytes: &[u8],
    remotes: &[Vec<u8>],
    configured_remote: Option<&[u8]>,
    configured_merge: Option<&[u8]>,
    expected_branch_identity: &str,
    remote_identity: &str,
    dst_ref_identity: &str,
    expected_remote_oid: &str,
    set_upstream: bool,
) -> Result<ResolvedPushPlan, CommandError> {
    if encode_bytes_hex(branch_bytes) != expected_branch_identity {
        return Err(CommandError::internal(format!(
            "Checked-out branch changed before force push with lease started (current branch: `{branch_name}`)."
        )));
    }
    if !is_valid_oid_hex(expected_remote_oid) {
        return Err(CommandError::internal(
            "Refused force push with lease because expected remote commit OID is invalid.",
        ));
    }
    let raw_dst = decode_bytes_hex(dst_ref_identity).ok_or_else(|| {
        CommandError::internal("Refused force push with lease: invalid target ref identity.")
    })?;
    let dst_ref_bytes = validate_and_normalize_dst_ref(&raw_dst)?;

    let has_upstream = configured_remote.is_some() && configured_merge.is_some();
    let remote_bytes = if let (Some(cfg_remote), Some(cfg_merge)) =
        (configured_remote, configured_merge)
    {
        let cfg_dst = validate_and_normalize_dst_ref(cfg_merge)?;
        if encode_bytes_hex(cfg_remote) != remote_identity || cfg_dst != dst_ref_bytes {
            return Err(CommandError::internal(format!(
                "Upstream for branch `{branch_name}` changed before force push with lease started."
            )));
        }
        cfg_remote.to_vec()
    } else {
        find_remote_by_identity(remotes, remote_identity)
            .ok_or_else(|| CommandError::internal("Selected remote is no longer configured."))?
    };

    Ok(ResolvedPushPlan {
        remote_bytes,
        dst_ref_bytes,
        set_upstream: set_upstream && !has_upstream,
        has_upstream,
        force_lease_oid: Some(expected_remote_oid.to_owned()),
    })
}

fn resolve_push_plan(
    mode: &PushMode,
    branch_name: &str,
    branch_bytes: &[u8],
    remotes: &[Vec<u8>],
    configured_remote: Option<&[u8]>,
    configured_merge: Option<&[u8]>,
) -> Result<ResolvedPushPlan, CommandError> {
    match mode {
        PushMode::Default => {
            resolve_default_push(branch_bytes, remotes, configured_remote, configured_merge)
        }
        PushMode::SetUpstream {
            remote_identity,
            expected_branch_identity,
        } => resolve_set_upstream_push(
            branch_name,
            branch_bytes,
            remotes,
            configured_remote,
            configured_merge,
            remote_identity,
            expected_branch_identity,
        ),
        PushMode::ForceWithLease {
            expected_branch_identity,
            remote_identity,
            dst_ref_identity,
            expected_remote_oid,
            set_upstream,
        } => resolve_force_with_lease_push(
            branch_name,
            branch_bytes,
            remotes,
            configured_remote,
            configured_merge,
            expected_branch_identity,
            remote_identity,
            dst_ref_identity,
            expected_remote_oid,
            *set_upstream,
        ),
    }
}

fn build_push_command_args(
    branch_bytes: &[u8],
    plan: &ResolvedPushPlan,
    with_porcelain: bool,
) -> Vec<OsString> {
    let mut args = vec![OsString::from("push")];
    if with_porcelain {
        args.push(OsString::from("--porcelain"));
    }
    if let Some(expected_oid) = &plan.force_lease_oid {
        let mut lease_arg = Vec::with_capacity(
            b"--force-with-lease=".len() + plan.dst_ref_bytes.len() + 1 + expected_oid.len(),
        );
        lease_arg.extend_from_slice(b"--force-with-lease=");
        lease_arg.extend_from_slice(&plan.dst_ref_bytes);
        lease_arg.push(b':');
        lease_arg.extend_from_slice(expected_oid.as_bytes());
        args.push(OsString::from_vec(lease_arg));
    }
    if plan.set_upstream {
        args.push(OsString::from("--set-upstream"));
    }
    args.push(OsString::from("--"));
    args.push(OsString::from_vec(plan.remote_bytes.clone()));

    let mut refspec = Vec::with_capacity(
        b"refs/heads/".len() + branch_bytes.len() + 1 + plan.dst_ref_bytes.len(),
    );
    refspec.extend_from_slice(b"refs/heads/");
    refspec.extend_from_slice(branch_bytes);
    refspec.push(b':');
    refspec.extend_from_slice(&plan.dst_ref_bytes);
    args.push(OsString::from_vec(refspec));
    args
}

fn read_commit_oid(
    runner: &ProcessRunner,
    repo_path: &Path,
    rev: &OsStr,
) -> Result<Option<String>, CommandError> {
    let args = [
        OsStr::new("rev-parse"),
        OsStr::new("--verify"),
        OsStr::new("--quiet"),
        rev,
    ];
    let output = runner.run_git_output(repo_path, GitRunMode::Read, args)?;
    if !output.success {
        return Ok(None);
    }
    let oid = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    Ok(is_valid_oid_hex(&oid).then_some(oid))
}

fn count_ahead_behind_os(
    runner: &ProcessRunner,
    repo_path: &Path,
    range: &OsStr,
) -> Result<Option<(u32, u32)>, CommandError> {
    let args = [
        OsStr::new("rev-list"),
        OsStr::new("--left-right"),
        OsStr::new("--count"),
        range,
    ];
    let output = runner.run_git_output(repo_path, GitRunMode::Read, args)?;
    if output.success {
        Ok(parse_ahead_behind_counts(&output.stdout))
    } else {
        Ok(None)
    }
}

fn fetch_and_classify_push_rejection(
    runner: &ProcessRunner,
    repo_path: &Path,
    branch_name: &str,
    branch_bytes: &[u8],
    config_stdout: &[u8],
    plan: &ResolvedPushPlan,
) -> Result<Option<PushRejectedInfo>, CommandError> {
    let (remote_oid, counts) = if plan.remote_bytes == b"." {
        let mut commit_rev = plan.dst_ref_bytes.clone();
        commit_rev.extend_from_slice(b"^{commit}");
        let oid = read_commit_oid(runner, repo_path, OsStr::from_bytes(&commit_rev))?;
        let mut range = Vec::with_capacity(b"HEAD...".len() + plan.dst_ref_bytes.len());
        range.extend_from_slice(b"HEAD...");
        range.extend_from_slice(&plan.dst_ref_bytes);
        let counts = count_ahead_behind_os(runner, repo_path, OsStr::from_bytes(&range))?;
        (oid, counts)
    } else {
        if validate_remote_fetch_config(config_stdout, &plan.remote_bytes).is_err() {
            return Ok(None);
        }

        let remote_os = OsStr::from_bytes(&plan.remote_bytes);
        let dst_os = OsStr::from_bytes(&plan.dst_ref_bytes);

        let fetch_remote = runner.run_git_output(
            repo_path,
            GitRunMode::Mutation,
            [
                OsStr::new("fetch"),
                OsStr::new("--no-prune"),
                OsStr::new("--no-prune-tags"),
                OsStr::new("--no-recurse-submodules"),
                OsStr::new("--"),
                remote_os,
            ],
        )?;
        if !fetch_remote.success {
            return Ok(None);
        }

        // Fetch only the rejected target branch into `FETCH_HEAD` so the exact
        // remote commit OID and divergence counts work even with single-branch
        // refspecs or before an upstream tracking ref exists.
        let fetch_target = runner.run_git_output(
            repo_path,
            GitRunMode::Mutation,
            [
                OsStr::new("fetch"),
                OsStr::new("--no-tags"),
                OsStr::new("--no-prune"),
                OsStr::new("--no-prune-tags"),
                OsStr::new("--no-recurse-submodules"),
                OsStr::new("--"),
                remote_os,
                dst_os,
            ],
        )?;
        if !fetch_target.success {
            return Ok(None);
        }

        let oid = read_commit_oid(runner, repo_path, OsStr::new("FETCH_HEAD^{commit}"))?;
        let counts = count_ahead_behind_os(runner, repo_path, OsStr::new("HEAD...FETCH_HEAD"))?;
        (oid, counts)
    };

    let (Some(expected_remote_oid), Some((ahead, behind))) = (remote_oid, counts) else {
        return Ok(None);
    };
    if behind == 0 {
        return Ok(None);
    }

    let can_pull = plan.has_upstream;
    let can_force_with_lease = ahead > 0;
    if !can_pull && !can_force_with_lease {
        return Ok(None);
    }

    let upstream = if plan.has_upstream {
        resolve_upstream_display_name(runner, repo_path, &plan.remote_bytes, &plan.dst_ref_bytes)
    } else {
        format_fallback_upstream(&plan.remote_bytes, &plan.dst_ref_bytes)
    };

    Ok(Some(PushRejectedInfo {
        branch: branch_name.to_owned(),
        branch_identity: encode_bytes_hex(branch_bytes),
        remote: String::from_utf8_lossy(&plan.remote_bytes).into_owned(),
        remote_identity: encode_bytes_hex(&plan.remote_bytes),
        upstream,
        dst_ref_identity: encode_bytes_hex(&plan.dst_ref_bytes),
        expected_remote_oid,
        ahead,
        behind,
        can_pull,
        can_force_with_lease,
        set_upstream: !plan.has_upstream,
    }))
}

/// Pushes the checked-out branch according to `mode`, classifying rejected
/// branch updates via `--porcelain` + post-rejection fetch (AC-043, AC-044,
/// AC-045, AC-046, AC-074, AC-075, AC-084, D8, D17).
pub(crate) fn run_push(
    runner: &ProcessRunner,
    repo_path: &Path,
    mode: &PushMode,
) -> Result<PushResult, CommandError> {
    let CurrentHeadBranch::Branch {
        name: branch_name,
        raw_bytes: branch_bytes,
    } = read_current_head_branch(runner, repo_path)?
    else {
        return Err(CommandError::internal(
            "Cannot push while HEAD is detached.",
        ));
    };

    if !has_head_commit(runner, repo_path)? {
        return Err(CommandError::internal(format!(
            "Cannot push branch `{branch_name}` because it has no commits yet."
        )));
    }

    let remotes = read_remotes(runner, repo_path)?;
    let config_stdout = read_git_config_list(runner, repo_path)?;
    let config = parse_branch_pull_config(&config_stdout, &branch_bytes);
    let plan = resolve_push_plan(
        mode,
        &branch_name,
        &branch_bytes,
        &remotes,
        config.remote.as_deref(),
        config.merge.as_deref(),
    )?;

    let push_args = build_push_command_args(&branch_bytes, &plan, true);
    let equiv_args = build_push_command_args(&branch_bytes, &plan, false);
    let equivalent_command = format_command_line("git", &equiv_args);

    let output = runner.run_git_output(repo_path, GitRunMode::Mutation, push_args)?;
    if output.success {
        let remote = String::from_utf8_lossy(&plan.remote_bytes).into_owned();
        let upstream = if plan.has_upstream || plan.set_upstream {
            resolve_upstream_display_name(
                runner,
                repo_path,
                &plan.remote_bytes,
                &plan.dst_ref_bytes,
            )
        } else {
            format_fallback_upstream(&plan.remote_bytes, &plan.dst_ref_bytes)
        };
        return Ok(PushResult {
            branch: branch_name,
            remote,
            upstream,
            command: equivalent_command,
            set_upstream: plan.set_upstream,
            forced_with_lease: plan.force_lease_oid.is_some(),
        });
    }

    if let Some(lock_path) = runner.detect_index_lock(repo_path) {
        return Err(CommandError::from_git_failure(
            equivalent_command,
            output.exit_code,
            &output.stdout,
            &output.stderr,
            FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            },
        ));
    }

    if !matches!(mode, PushMode::ForceWithLease { .. })
        && parse_push_porcelain_rejected_ref(&output.stdout, &plan.dst_ref_bytes)
        && let Ok(Some(rejected_info)) = fetch_and_classify_push_rejection(
            runner,
            repo_path,
            &branch_name,
            &branch_bytes,
            &config_stdout,
            &plan,
        )
    {
        return Err(CommandError::push_rejected(
            rejected_info,
            equivalent_command,
            output.exit_code,
            &output.stdout,
            &output.stderr,
        ));
    }

    Err(CommandError::from_git_failure(
        equivalent_command,
        output.exit_code,
        &output.stdout,
        &output.stderr,
        FailureClass::Other,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::{ExecutableKind, PathSource, ResolvedExecutables, ShellEnv};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::sync::Arc;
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

    fn init_repo(runner: &ProcessRunner, dir: &Path) {
        fs::create_dir_all(dir).expect("create repo dir");
        runner
            .run_git(dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "user.name", "Canopy Test"],
            )
            .expect("set user.name");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "user.email", "test@example.com"],
            )
            .expect("set user.email");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "commit.gpgsign", "false"],
            )
            .expect("disable gpgsign");
        git_commit(runner, dir, "README.md", "hello\n", "initial");
    }

    fn init_bare(runner: &ProcessRunner, dir: &Path) {
        fs::create_dir_all(dir).expect("create bare dir");
        runner
            .run_git(dir, GitRunMode::Mutation, ["init", "--bare", "-b", "main"])
            .expect("git init --bare");
    }

    fn rev_parse_oid(runner: &ProcessRunner, dir: &Path, rev: &str) -> String {
        let out = runner
            .run_git(dir, GitRunMode::Read, ["rev-parse", rev])
            .expect("rev-parse");
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    fn setup_cloned_repo_with_bare_remote(
        runner: &ProcessRunner,
        temp: &TempDir,
    ) -> (PathBuf, PathBuf, PathBuf) {
        let bare = temp.path().join("origin.git");
        let seed = temp.path().join("seed");
        let local = temp.path().join("local");

        init_bare(runner, &bare);
        init_repo(runner, &seed);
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
            .expect("push main");
        runner
            .run_git(
                temp.path(),
                GitRunMode::Mutation,
                ["clone", &bare.to_string_lossy(), &local.to_string_lossy()],
            )
            .expect("clone local");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "user.name", "Canopy Test"],
            )
            .expect("set user.name");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "user.email", "test@example.com"],
            )
            .expect("set user.email");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["config", "commit.gpgsign", "false"],
            )
            .expect("disable gpgsign");

        (bare, seed, local)
    }

    #[test]
    fn parses_push_porcelain_rejected_ref_lines() {
        let sample = b"To /tmp/origin.git\n!\trefs/heads/main:refs/heads/main\t[rejected] (non-fast-forward)\nDone\n";
        assert!(parse_push_porcelain_rejected_ref(
            sample,
            b"refs/heads/main"
        ));
        assert!(!parse_push_porcelain_rejected_ref(
            sample,
            b"refs/heads/other"
        ));

        let deleted = b"!\t(delete):refs/heads/main\t[remote rejected] (hook)\n";
        assert!(!parse_push_porcelain_rejected_ref(
            deleted,
            b"refs/heads/main"
        ));

        let fast_forward = b"*\trefs/heads/topic:refs/heads/topic\t[new branch]\n";
        assert!(!parse_push_porcelain_rejected_ref(
            fast_forward,
            b"refs/heads/topic"
        ));

        let crlf = b"!\trefs/heads/feat:refs/heads/feat\t[rejected] (fetch first)\r\n";
        assert!(parse_push_porcelain_rejected_ref(crlf, b"refs/heads/feat"));
    }

    #[test]
    fn validates_oid_and_hex_identities_and_default_origin_selection() {
        let raw = b"feat/non-utf8-\xff";
        let hex = encode_bytes_hex(raw);
        assert_eq!(decode_bytes_hex(&hex).as_deref(), Some(raw.as_slice()));
        assert_eq!(decode_bytes_hex("abc"), None);

        assert!(is_valid_oid_hex(&"a".repeat(40)));
        assert!(is_valid_oid_hex(&"b".repeat(64)));
        assert!(!is_valid_oid_hex(&"z".repeat(40)));
        assert!(!is_valid_oid_hex("deadbeef"));

        let remotes = vec![b"upstream".to_vec(), b"origin".to_vec()];
        assert_eq!(
            select_default_remote_identity(&remotes),
            Some(encode_bytes_hex(b"origin"))
        );

        let no_origin = vec![b"fork".to_vec(), b"upstream".to_vec()];
        assert_eq!(
            select_default_remote_identity(&no_origin),
            Some(encode_bytes_hex(b"fork"))
        );

        assert_eq!(
            validate_and_normalize_dst_ref(b"topic").expect("short ref"),
            b"refs/heads/topic"
        );
        assert_eq!(
            validate_and_normalize_dst_ref(b"refs/heads/topic").expect("full ref"),
            b"refs/heads/topic"
        );
        assert!(validate_and_normalize_dst_ref(b"refs/tags/v1.0").is_err());
        assert!(validate_and_normalize_dst_ref(b"--force").is_err());
    }

    #[test]
    fn pushes_to_configured_upstream_including_differently_named_upstream() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (bare, _seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["checkout", "-b", "local-work", "origin/main"],
            )
            .expect("checkout local-work tracking origin/main");
        git_commit(&runner, &local, "a.txt", "a\n", "ahead commit");

        let target = read_push_target(&runner, &local).expect("read push target");
        assert!(matches!(
            target,
            PushTarget::Upstream {
                ref branch,
                ref remote,
                ref upstream,
                ..
            } if branch == "local-work" && remote == "origin" && upstream == "origin/main"
        ));

        let result = run_push(&runner, &local, &PushMode::Default).expect("push succeeds");
        assert_eq!(result.branch, "local-work");
        assert_eq!(result.remote, "origin");
        assert_eq!(result.upstream, "origin/main");
        assert!(!result.set_upstream);
        assert!(!result.forced_with_lease);
        assert_eq!(
            result.command,
            "git push -- origin refs/heads/local-work:refs/heads/main"
        );

        assert_eq!(
            rev_parse_oid(&runner, &bare, "refs/heads/main"),
            rev_parse_oid(&runner, &local, "HEAD")
        );
    }

    #[test]
    fn first_push_with_single_remote_pushes_and_sets_upstream() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (bare, _seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["checkout", "-b", "feat/first"],
            )
            .expect("create local branch");
        git_commit(&runner, &local, "first.txt", "1\n", "first push commit");

        let target = read_push_target(&runner, &local).expect("read push target");
        assert!(matches!(
            target,
            PushTarget::SingleRemote {
                ref branch,
                ref remote,
                ..
            } if branch == "feat/first" && remote == "origin"
        ));

        let result = run_push(&runner, &local, &PushMode::Default).expect("first push succeeds");
        assert!(result.set_upstream);
        assert!(!result.forced_with_lease);
        assert_eq!(result.upstream, "origin/feat/first");
        assert_eq!(
            result.command,
            "git push --set-upstream -- origin refs/heads/feat/first:refs/heads/feat/first"
        );

        assert_eq!(
            rev_parse_oid(&runner, &bare, "refs/heads/feat/first"),
            rev_parse_oid(&runner, &local, "HEAD")
        );
        let after_target = read_push_target(&runner, &local).expect("read push target after");
        assert!(matches!(
            after_target,
            PushTarget::Upstream {
                ref upstream,
                ..
            } if upstream == "origin/feat/first"
        ));
    }

    #[test]
    fn multiple_remotes_preselects_origin_and_sets_chosen_upstream() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, _seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);
        let fork_bare = temp.path().join("fork.git");
        init_bare(&runner, &fork_bare);
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["remote", "add", "fork", &fork_bare.to_string_lossy()],
            )
            .expect("add fork remote");
        runner
            .run_git(
                &local,
                GitRunMode::Mutation,
                ["checkout", "-b", "feat/multi"],
            )
            .expect("create feat/multi");
        git_commit(&runner, &local, "multi.txt", "m\n", "multi commit");

        let target = read_push_target(&runner, &local).expect("read push target");
        let (branch_identity, remotes, default_remote_identity) = match target {
            PushTarget::MultipleRemotes {
                branch,
                branch_identity,
                remotes,
                default_remote_identity,
            } => {
                assert_eq!(branch, "feat/multi");
                Some((branch_identity, remotes, default_remote_identity))
            }
            _ => None,
        }
        .expect("expected MultipleRemotes");
        let origin_option = remotes
            .iter()
            .find(|r| r.name == "origin")
            .expect("origin option");
        assert_eq!(default_remote_identity, origin_option.identity);

        let default_err = run_push(&runner, &local, &PushMode::Default)
            .expect_err("default push refuses ambiguous multiple remotes");
        assert_eq!(default_err.failure_class, FailureClass::Other);

        let fork_option = remotes
            .iter()
            .find(|r| r.name == "fork")
            .expect("fork option");
        let pushed = run_push(
            &runner,
            &local,
            &PushMode::SetUpstream {
                remote_identity: fork_option.identity.clone(),
                expected_branch_identity: branch_identity,
            },
        )
        .expect("push to chosen fork remote");
        assert!(pushed.set_upstream);
        assert_eq!(pushed.remote, "fork");
        assert_eq!(pushed.upstream, "fork/feat/multi");
        assert_eq!(
            rev_parse_oid(&runner, &fork_bare, "refs/heads/feat/multi"),
            rev_parse_oid(&runner, &local, "HEAD")
        );
    }

    #[test]
    fn no_remote_reports_no_remote_and_refuses_push() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let local = temp.path().join("no-remote");
        init_repo(&runner, &local);

        let target = read_push_target(&runner, &local).expect("read push target");
        assert_eq!(target, PushTarget::NoRemote);

        let err = run_push(&runner, &local, &PushMode::Default)
            .expect_err("push with no remote is refused");
        assert_eq!(err.failure_class, FailureClass::Other);
    }

    #[test]
    fn rejected_push_when_remote_is_ahead_fetches_and_offers_pull_only() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (_bare, seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

        // Advance bare remote without fetching in `local` (stale remote-tracking ref).
        git_commit(&runner, &seed, "remote.txt", "r\n", "remote ahead");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push remote commit");
        let remote_oid = rev_parse_oid(&runner, &seed, "HEAD");

        // Push from `local` when local has no new commits (`ahead == 0`, `behind == 1`).
        // Wait: `git push` with `ahead == 0` and `behind == 1` is non-fast-forward rejected!
        let err = run_push(&runner, &local, &PushMode::Default)
            .expect_err("push behind remote must be rejected");
        let info = match &err.failure_class {
            FailureClass::PushRejected(info) => Some(info.as_ref()),
            _ => None,
        }
        .expect("expected PushRejected");

        assert_eq!(info.branch, "main");
        assert_eq!(info.remote, "origin");
        assert_eq!(info.upstream, "origin/main");
        assert_eq!(info.ahead, 0);
        assert_eq!(info.behind, 1);
        assert!(info.can_pull);
        assert!(!info.can_force_with_lease);
        assert_eq!(info.expected_remote_oid, remote_oid);

        // Post-rejection fetch refreshed `origin/main` in `local`.
        assert_eq!(
            rev_parse_oid(&runner, &local, "refs/remotes/origin/main"),
            remote_oid
        );
    }

    #[test]
    fn rejected_push_when_both_sides_ahead_refuses_stale_lease_and_accepts_fresh_lease() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (bare, seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

        git_commit(&runner, &seed, "r1.txt", "r1\n", "remote commit 1");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push r1");
        let r1_oid = rev_parse_oid(&runner, &seed, "HEAD");

        git_commit(&runner, &local, "l1.txt", "l1\n", "local commit 1");

        // Push fails behind stale tracking ref and classifies both sides ahead.
        let err = run_push(&runner, &local, &PushMode::Default)
            .expect_err("diverged push must be rejected");
        let info = match &err.failure_class {
            FailureClass::PushRejected(info) => Some(info.clone()),
            _ => None,
        }
        .expect("expected PushRejected");
        assert_eq!(info.ahead, 1);
        assert_eq!(info.behind, 1);
        assert!(info.can_pull);
        assert!(info.can_force_with_lease);
        assert_eq!(info.expected_remote_oid, r1_oid);

        // Advance remote again so `r1_oid` becomes a stale lease!
        git_commit(&runner, &seed, "r2.txt", "r2\n", "remote commit 2");
        runner
            .run_git(&seed, GitRunMode::Mutation, ["push", "origin", "main"])
            .expect("push r2");
        let r2_oid = rev_parse_oid(&runner, &seed, "HEAD");

        let stale_err = run_push(
            &runner,
            &local,
            &PushMode::ForceWithLease {
                expected_branch_identity: info.branch_identity.clone(),
                remote_identity: info.remote_identity.clone(),
                dst_ref_identity: info.dst_ref_identity.clone(),
                expected_remote_oid: info.expected_remote_oid.clone(),
                set_upstream: info.set_upstream,
            },
        )
        .expect_err("stale lease must be refused");
        assert_eq!(stale_err.failure_class, FailureClass::Other);
        assert!(stale_err.command.as_deref().is_some_and(|cmd| {
            cmd.contains(&format!("--force-with-lease=refs/heads/main:{r1_oid}"))
        }));
        assert_eq!(rev_parse_oid(&runner, &bare, "refs/heads/main"), r2_oid);

        // Now push again to get fresh lease (`r2_oid`), then force push with lease succeeds.
        let fresh_err =
            run_push(&runner, &local, &PushMode::Default).expect_err("re-push gets fresh lease");
        let fresh_info = match &fresh_err.failure_class {
            FailureClass::PushRejected(info) => Some(info.clone()),
            _ => None,
        }
        .expect("expected PushRejected");
        assert_eq!(fresh_info.behind, 2);
        assert_eq!(fresh_info.expected_remote_oid, r2_oid);

        let forced = run_push(
            &runner,
            &local,
            &PushMode::ForceWithLease {
                expected_branch_identity: fresh_info.branch_identity,
                remote_identity: fresh_info.remote_identity,
                dst_ref_identity: fresh_info.dst_ref_identity,
                expected_remote_oid: fresh_info.expected_remote_oid,
                set_upstream: fresh_info.set_upstream,
            },
        )
        .expect("fresh force-with-lease succeeds");
        assert!(forced.forced_with_lease);
        assert!(
            forced
                .command
                .contains(&format!("--force-with-lease=refs/heads/main:{r2_oid}"))
        );
        assert_eq!(
            rev_parse_oid(&runner, &bare, "refs/heads/main"),
            rev_parse_oid(&runner, &local, "HEAD")
        );
    }

    #[test]
    fn fast_forward_rejected_by_remote_hook_surfaces_git_message_and_command() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (bare, _seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);

        let hook_path = bare.join("hooks").join("pre-receive");
        fs::create_dir_all(hook_path.parent().expect("hooks parent")).expect("mkdir hooks");
        fs::write(
            &hook_path,
            "#!/bin/sh\necho 'policy: branch protected' >&2\nexit 1\n",
        )
        .expect("write pre-receive hook");
        let mut perms = fs::metadata(&hook_path).expect("stat").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&hook_path, perms).expect("chmod");

        git_commit(&runner, &local, "local.txt", "l\n", "local fast-forward");

        let err =
            run_push(&runner, &local, &PushMode::Default).expect_err("hook rejection fails push");
        assert_eq!(err.failure_class, FailureClass::Other);
        assert!(err.output.contains("policy: branch protected"));
        assert_eq!(
            err.command.as_deref(),
            Some("git push -- origin refs/heads/main:refs/heads/main")
        );
    }

    #[test]
    fn unreachable_remote_fails_without_waiting_and_reports_equivalent_command() {
        let temp = TempDir::new().expect("temp dir");
        let runner = isolated_git_runner(temp.path());
        let (bare, _seed, local) = setup_cloned_repo_with_bare_remote(&runner, &temp);
        fs::remove_dir_all(&bare).expect("remove bare remote");

        git_commit(&runner, &local, "local.txt", "l\n", "local commit");

        let err =
            run_push(&runner, &local, &PushMode::Default).expect_err("unreachable remote fails");
        assert_eq!(err.failure_class, FailureClass::Other);
        assert_ne!(err.output, "");
        assert_eq!(
            err.command.as_deref(),
            Some("git push -- origin refs/heads/main:refs/heads/main")
        );
    }
}
