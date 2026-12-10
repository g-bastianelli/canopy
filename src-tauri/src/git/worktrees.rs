use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::{CommandError, FailureClass};
use crate::git::history::is_valid_commit_oid;
use crate::git::runner::{GitRunMode, ProcessRunner};

/// Worktree entry parsed from `git worktree list --porcelain -z`.
///
/// `path` is `None` only when Git reports the shared metadata directory as a
/// non-bare primary entry (for example in a `--separate-git-dir` checkout read
/// from a linked worktree without `core.worktree`) and the checkout path
/// cannot be resolved from Git metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[expect(
    clippy::struct_excessive_bools,
    reason = "IPC DTO mirrors git worktree porcelain boolean attributes"
)]
pub struct WorktreeInfo {
    pub path: Option<String>,
    pub name: String,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub branch_ref: Option<String>,
    pub is_detached: bool,
    pub is_bare: bool,
    pub is_locked: bool,
    pub lock_reason: Option<String>,
    pub is_missing: bool,
    pub missing_reason: Option<String>,
    pub is_current: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedWorktree {
    pub(crate) raw_path: Vec<u8>,
    pub(crate) info: WorktreeInfo,
}

#[derive(Default)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "intermediate builder for WorktreeInfo porcelain fields"
)]
struct RawWorktreeStanza {
    path_bytes: Option<Vec<u8>>,
    head: Option<String>,
    branch_ref: Option<String>,
    is_detached: bool,
    is_bare: bool,
    is_locked: bool,
    lock_reason: Option<String>,
    is_missing: bool,
    missing_reason: Option<String>,
}

pub(crate) fn parse_worktree_list_porcelain_z(
    bytes: &[u8],
) -> Result<Vec<ParsedWorktree>, CommandError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }

    let mut worktrees = Vec::new();
    let mut current: Option<RawWorktreeStanza> = None;

    for token in bytes.split(|&byte| byte == b'\0') {
        if token.is_empty() {
            if let Some(stanza) = current.take() {
                worktrees.push(finalize_stanza(stanza)?);
            }
            continue;
        }

        if let Some(path_bytes) = token.strip_prefix(b"worktree ") {
            if let Some(previous) = current.take() {
                worktrees.push(finalize_stanza(previous)?);
            }
            current = Some(RawWorktreeStanza {
                path_bytes: Some(path_bytes.to_vec()),
                ..RawWorktreeStanza::default()
            });
            continue;
        }

        let stanza = current.as_mut().ok_or_else(|| {
            CommandError::internal("Worktree attribute appeared before `worktree <path>` line.")
        })?;

        if let Some(head_bytes) = token.strip_prefix(b"HEAD ") {
            let head_str = String::from_utf8_lossy(head_bytes).trim().to_owned();
            stanza.head = is_valid_commit_oid(&head_str).then_some(head_str);
        } else if let Some(branch_bytes) = token.strip_prefix(b"branch ") {
            let branch_ref = String::from_utf8_lossy(branch_bytes).into_owned();
            stanza.branch_ref = (!branch_ref.is_empty()).then_some(branch_ref);
        } else if token == b"detached" {
            stanza.is_detached = true;
        } else if token == b"bare" {
            stanza.is_bare = true;
        } else if token == b"locked" {
            stanza.is_locked = true;
            stanza.lock_reason = None;
        } else if let Some(reason_bytes) = token.strip_prefix(b"locked ") {
            stanza.is_locked = true;
            stanza.lock_reason = non_empty_lossy(reason_bytes);
        } else if token == b"prunable" {
            stanza.is_missing = true;
            stanza.missing_reason = None;
        } else if let Some(reason_bytes) = token.strip_prefix(b"prunable ") {
            stanza.is_missing = true;
            stanza.missing_reason = non_empty_lossy(reason_bytes);
        }
    }

    if let Some(stanza) = current.take() {
        worktrees.push(finalize_stanza(stanza)?);
    }

    Ok(worktrees)
}

pub(crate) fn read_worktrees(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Vec<WorktreeInfo>, CommandError> {
    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["worktree", "list", "--porcelain", "-z"],
    )?;
    let parsed = parse_worktree_list_porcelain_z(&output.stdout)?;

    let common_dir = read_canonical_git_rev_parse_path(runner, repo_path, "--git-common-dir")?;
    let canonical_repo = fs::canonicalize(repo_path).unwrap_or_else(|_| repo_path.to_path_buf());
    let canonical_entries: Vec<Option<PathBuf>> = parsed
        .iter()
        .map(|entry| {
            (!entry.info.is_missing)
                .then(|| fs::canonicalize(Path::new(OsStr::from_bytes(&entry.raw_path))).ok())
                .flatten()
        })
        .collect();

    let needs_primary_resolution =
        parsed
            .iter()
            .zip(&canonical_entries)
            .any(|(entry, canonical)| {
                !entry.info.is_bare
                    && !entry.info.is_missing
                    && canonical.as_ref() == Some(&common_dir)
            });

    let primary_checkout_override = if needs_primary_resolution {
        let git_dir = read_canonical_git_rev_parse_path(runner, repo_path, "--git-dir")?;
        resolve_primary_checkout_override(
            runner,
            repo_path,
            &git_dir,
            &common_dir,
            &canonical_repo,
        )?
    } else {
        None
    };

    Ok(parsed
        .into_iter()
        .zip(canonical_entries)
        .map(|(entry, canonical_entry)| {
            resolve_worktree_entry(
                entry,
                canonical_entry.as_deref(),
                repo_path,
                &canonical_repo,
                &common_dir,
                primary_checkout_override.as_deref(),
            )
        })
        .collect())
}

fn read_canonical_git_rev_parse_path(
    runner: &ProcessRunner,
    repo_path: &Path,
    flag: &str,
) -> Result<PathBuf, CommandError> {
    let output = runner.run_git(repo_path, GitRunMode::Read, ["rev-parse", flag])?;
    let trimmed = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
    let candidate = Path::new(OsStr::from_bytes(trimmed));
    Ok(join_and_canonicalize(repo_path, candidate))
}

fn resolve_primary_checkout_override(
    runner: &ProcessRunner,
    repo_path: &Path,
    git_dir: &Path,
    common_dir: &Path,
    canonical_repo: &Path,
) -> Result<Option<PathBuf>, CommandError> {
    if git_dir == common_dir {
        return Ok(Some(canonical_repo.to_path_buf()));
    }

    let Some(raw_worktree) = read_configured_primary_worktree(runner, repo_path, common_dir)?
    else {
        return Ok(None);
    };
    if raw_worktree.is_empty() {
        return Ok(None);
    }

    let candidate = join_and_canonicalize(common_dir, Path::new(OsStr::from_bytes(&raw_worktree)));
    if !candidate.is_dir() {
        return Ok(None);
    }

    let candidate_git_dir = read_optional_canonical_git_dir(runner, repo_path, &candidate)?;
    Ok((candidate_git_dir.as_deref() == Some(common_dir)).then_some(candidate))
}

fn read_configured_primary_worktree(
    runner: &ProcessRunner,
    repo_path: &Path,
    common_dir: &Path,
) -> Result<Option<Vec<u8>>, CommandError> {
    if let Some(value) = read_primary_scoped_worktree(runner, repo_path, common_dir)? {
        return Ok(Some(value));
    }

    // Fallback when `common_dir` discovery is skipped (for example under
    // checkout-scoped `safe.directory`, missing primary `HEAD`, or when a
    // `git` shim re-exports `GIT_CONFIG` after spawning): query shared config
    // files in `common_dir`'s primary context (`--git-dir` + `--work-tree`),
    // reading `extensions.worktreeConfig` with `--no-includes`. Only if a probe
    // itself fails do we run a bounded gentle discovery check (`patch-id`) to
    // tell an undiscoverable `common_dir` (leave unset) from a trusted config
    // error masked by a shim's `GIT_CONFIG` (preserve error).
    let shared_config = common_dir.join("config");
    if !shared_config.is_file() {
        return Ok(None);
    }

    let worktree_config_enabled = match read_git_config_probe(
        runner,
        repo_path,
        [
            OsStr::new("--git-dir"),
            common_dir.as_os_str(),
            OsStr::new("--work-tree"),
            common_dir.as_os_str(),
            OsStr::new("config"),
            OsStr::new("--no-includes"),
            OsStr::new("--null"),
            OsStr::new("--file"),
            shared_config.as_os_str(),
            OsStr::new("--type=bool"),
            OsStr::new("--get"),
            OsStr::new("extensions.worktreeConfig"),
        ],
    )? {
        ConfigProbe::Value(value) => value == b"true",
        ConfigProbe::Missing => false,
        ConfigProbe::Failed(err) => {
            return resolve_fallback_probe_failure(runner, repo_path, common_dir, err);
        }
    };

    if worktree_config_enabled {
        let primary_worktree_config = common_dir.join("config.worktree");
        if primary_worktree_config.is_file() {
            match read_git_config_probe(
                runner,
                repo_path,
                [
                    OsStr::new("--git-dir"),
                    common_dir.as_os_str(),
                    OsStr::new("--work-tree"),
                    common_dir.as_os_str(),
                    OsStr::new("config"),
                    OsStr::new("--includes"),
                    OsStr::new("--null"),
                    OsStr::new("--file"),
                    primary_worktree_config.as_os_str(),
                    OsStr::new("--get"),
                    OsStr::new("core.worktree"),
                ],
            )? {
                ConfigProbe::Value(value) => return Ok(Some(value)),
                ConfigProbe::Missing => {}
                ConfigProbe::Failed(err) => {
                    return resolve_fallback_probe_failure(runner, repo_path, common_dir, err);
                }
            }
        }
    }

    match read_git_config_probe(
        runner,
        repo_path,
        [
            OsStr::new("--git-dir"),
            common_dir.as_os_str(),
            OsStr::new("--work-tree"),
            common_dir.as_os_str(),
            OsStr::new("config"),
            OsStr::new("--includes"),
            OsStr::new("--null"),
            OsStr::new("--file"),
            shared_config.as_os_str(),
            OsStr::new("--get"),
            OsStr::new("core.worktree"),
        ],
    )? {
        ConfigProbe::Value(value) => Ok(Some(value)),
        ConfigProbe::Missing => Ok(None),
        ConfigProbe::Failed(err) => {
            resolve_fallback_probe_failure(runner, repo_path, common_dir, err)
        }
    }
}

enum ConfigProbe {
    Value(Vec<u8>),
    Missing,
    Failed(CommandError),
}

enum PrimaryDiscoveryCeiling<'a> {
    Bounded(&'a Path),
    Unbounded,
    Skip,
}

fn primary_discovery_ceiling<'a>(
    runner: &ProcessRunner,
    repo_path: &Path,
    common_dir: &'a Path,
) -> Result<PrimaryDiscoveryCeiling<'a>, CommandError> {
    if let Some(parent) = common_dir.parent()
        && !parent.as_os_str().as_bytes().contains(&b':')
    {
        return Ok(PrimaryDiscoveryCeiling::Bounded(parent));
    }
    // Git splits `GIT_CEILING_DIRECTORIES` on `:`. When `common_dir.parent()`
    // contains `:`, check whether Git recognizes `common_dir` itself as a valid
    // gitdir (without reading config or climbing); if so, discovery stops at
    // `common_dir` and cannot climb into enclosing repositories.
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        [
            OsStr::new("rev-parse"),
            OsStr::new("--resolve-git-dir"),
            common_dir.as_os_str(),
        ],
    )?;
    Ok(if output.success {
        PrimaryDiscoveryCeiling::Unbounded
    } else {
        PrimaryDiscoveryCeiling::Skip
    })
}

fn resolve_fallback_probe_failure(
    runner: &ProcessRunner,
    repo_path: &Path,
    common_dir: &Path,
    err: CommandError,
) -> Result<Option<Vec<u8>>, CommandError> {
    let ceiling = match primary_discovery_ceiling(runner, repo_path, common_dir)? {
        PrimaryDiscoveryCeiling::Bounded(parent) => Some(parent),
        PrimaryDiscoveryCeiling::Unbounded => None,
        PrimaryDiscoveryCeiling::Skip => return Ok(None),
    };
    let output = runner.run_git_config_probe(
        repo_path,
        ceiling,
        [
            OsStr::new("-C"),
            common_dir.as_os_str(),
            OsStr::new("--work-tree"),
            common_dir.as_os_str(),
            OsStr::new("-c"),
            OsStr::new("safe.bareRepository=all"),
            OsStr::new("hash-object"),
            OsStr::new("--no-filters"),
            OsStr::new("--stdin"),
        ],
    )?;
    if output.success {
        return Ok(None);
    }
    Err(err)
}

fn read_git_config_probe<I, S>(
    runner: &ProcessRunner,
    repo_path: &Path,
    args: I,
) -> Result<ConfigProbe, CommandError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let output = runner.run_git_output(repo_path, GitRunMode::Read, args)?;
    if output.success {
        let trimmed = output.stdout.strip_suffix(b"\0").unwrap_or(&output.stdout);
        return Ok(ConfigProbe::Value(trimmed.to_vec()));
    }
    if output.exit_code == Some(1) {
        return Ok(ConfigProbe::Missing);
    }
    Ok(ConfigProbe::Failed(CommandError::from_git_failure(
        output.command,
        output.exit_code,
        &output.stdout,
        &output.stderr,
        FailureClass::Other,
    )))
}

fn read_primary_scoped_worktree(
    runner: &ProcessRunner,
    repo_path: &Path,
    common_dir: &Path,
) -> Result<Option<Vec<u8>>, CommandError> {
    // Evaluate in `common_dir`'s primary context so `extensions.worktreeConfig`,
    // `config.worktree` and `includeIf.gitdir` match primary Git behavior, while
    // `--work-tree <common_dir>` avoids chdir failures on stale `core.worktree`
    // and `-C <common_dir>` preserves Git's ownership checks.
    let ceiling = match primary_discovery_ceiling(runner, repo_path, common_dir)? {
        PrimaryDiscoveryCeiling::Bounded(parent) => Some(parent),
        PrimaryDiscoveryCeiling::Unbounded => None,
        PrimaryDiscoveryCeiling::Skip => return Ok(None),
    };
    let output = runner.run_git_config_probe(
        repo_path,
        ceiling,
        [
            OsStr::new("-C"),
            common_dir.as_os_str(),
            OsStr::new("--work-tree"),
            common_dir.as_os_str(),
            OsStr::new("-c"),
            OsStr::new("safe.bareRepository=all"),
            OsStr::new("config"),
            OsStr::new("--show-scope"),
            OsStr::new("--includes"),
            OsStr::new("--null"),
            OsStr::new("--get-all"),
            OsStr::new("core.worktree"),
        ],
    )?;
    if output.success {
        return Ok(parse_scoped_config_last_value(&output.stdout));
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

fn parse_scoped_config_last_value(stdout: &[u8]) -> Option<Vec<u8>> {
    let trimmed = stdout.strip_suffix(b"\0").unwrap_or(stdout);
    if trimmed.is_empty() {
        return None;
    }

    let fields: Vec<&[u8]> = trimmed.split(|byte| *byte == b'\0').collect();
    let (pairs, _) = fields.as_chunks::<2>();
    let mut selected = None;
    for [scope, value] in pairs {
        if *scope == b"local" || *scope == b"worktree" {
            selected = Some((*value).to_vec());
        }
    }
    selected
}

fn read_optional_canonical_git_dir(
    runner: &ProcessRunner,
    caller_cwd: &Path,
    candidate_dir: &Path,
) -> Result<Option<PathBuf>, CommandError> {
    let output = runner.run_git_output(
        caller_cwd,
        GitRunMode::Read,
        [
            OsStr::new("-C"),
            candidate_dir.as_os_str(),
            OsStr::new("rev-parse"),
            OsStr::new("--git-dir"),
        ],
    )?;
    if output.success {
        let trimmed = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
        return Ok(Some(join_and_canonicalize(
            candidate_dir,
            Path::new(OsStr::from_bytes(trimmed)),
        )));
    }
    if output.exit_code == Some(128) {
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

fn resolve_worktree_entry(
    mut entry: ParsedWorktree,
    canonical_entry: Option<&Path>,
    repo_path: &Path,
    canonical_repo: &Path,
    common_dir: &Path,
    primary_checkout_override: Option<&Path>,
) -> WorktreeInfo {
    let raw_path = Path::new(OsStr::from_bytes(&entry.raw_path));
    if entry.info.is_missing {
        entry.info.is_current = raw_path == repo_path;
        return entry.info;
    }

    if !entry.info.is_bare && canonical_entry == Some(common_dir) {
        if let Some(primary) = primary_checkout_override {
            let primary_str = primary.to_string_lossy().into_owned();
            entry.info.name = display_name_for_path(primary, &primary_str);
            entry.info.path = Some(primary_str);
            entry.info.is_current = primary == canonical_repo;
        } else {
            entry.info.path = None;
            entry.info.is_current = false;
        }
        return entry.info;
    }

    entry.info.is_current = raw_path == repo_path || canonical_entry == Some(canonical_repo);
    entry.info
}

fn join_and_canonicalize(base: &Path, candidate: &Path) -> PathBuf {
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        base.join(candidate)
    };
    fs::canonicalize(&joined).unwrap_or(joined)
}

fn display_name_for_path(path: &Path, fallback: &str) -> String {
    path.file_name().map_or_else(
        || fallback.to_owned(),
        |entry| entry.to_string_lossy().into_owned(),
    )
}

fn finalize_stanza(stanza: RawWorktreeStanza) -> Result<ParsedWorktree, CommandError> {
    let path_bytes = stanza
        .path_bytes
        .ok_or_else(|| CommandError::internal("Worktree stanza missing path."))?;
    let path_os = OsStr::from_bytes(&path_bytes);
    let path_ref = Path::new(path_os);
    let path = path_ref.to_string_lossy().into_owned();
    let name = display_name_for_path(path_ref, &path);

    let branch = stanza.branch_ref.as_deref().map(|ref_name| {
        ref_name
            .strip_prefix("refs/heads/")
            .unwrap_or(ref_name)
            .to_owned()
    });

    Ok(ParsedWorktree {
        raw_path: path_bytes,
        info: WorktreeInfo {
            path: Some(path),
            name,
            head: stanza.head,
            branch,
            branch_ref: stanza.branch_ref,
            is_detached: stanza.is_detached,
            is_bare: stanza.is_bare,
            is_locked: stanza.is_locked,
            lock_reason: stanza.lock_reason,
            is_missing: stanza.is_missing,
            missing_reason: stanza.missing_reason,
            is_current: false,
        },
    })
}

fn non_empty_lossy(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes).into_owned();
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_recorded_worktree_porcelain_z_variants_and_preserves_raw_bytes() {
        let mut raw = Vec::new();
        raw.extend_from_slice(
            b"worktree /repos/canopy\0\
HEAD 1111111111111111111111111111111111111111\0\
branch refs/heads/main\0\0",
        );
        raw.extend_from_slice(
            b"worktree /repos/wt-detached\0\
HEAD 2222222222222222222222222222222222222222\0\
detached\0\
locked manually locked\0\0",
        );
        raw.extend_from_slice(
            b"worktree /repos/wt missing caf\xc3\xa9-\xff\0\
HEAD 0000000000000000000000000000000000000000\0\
detached\0\
prunable gitdir file points to non-existent location\0\
future-flag value\0\0",
        );

        let parsed = parse_worktree_list_porcelain_z(&raw).expect("parse porcelain-z");
        assert_eq!(parsed[2].raw_path, b"/repos/wt missing caf\xc3\xa9-\xff");

        let infos: Vec<WorktreeInfo> = parsed.into_iter().map(|entry| entry.info).collect();
        assert_eq!(
            infos,
            vec![
                WorktreeInfo {
                    path: Some("/repos/canopy".to_owned()),
                    name: "canopy".to_owned(),
                    head: Some("1111111111111111111111111111111111111111".to_owned()),
                    branch: Some("main".to_owned()),
                    branch_ref: Some("refs/heads/main".to_owned()),
                    is_detached: false,
                    is_bare: false,
                    is_locked: false,
                    lock_reason: None,
                    is_missing: false,
                    missing_reason: None,
                    is_current: false,
                },
                WorktreeInfo {
                    path: Some("/repos/wt-detached".to_owned()),
                    name: "wt-detached".to_owned(),
                    head: Some("2222222222222222222222222222222222222222".to_owned()),
                    branch: None,
                    branch_ref: None,
                    is_detached: true,
                    is_bare: false,
                    is_locked: true,
                    lock_reason: Some("manually locked".to_owned()),
                    is_missing: false,
                    missing_reason: None,
                    is_current: false,
                },
                WorktreeInfo {
                    path: Some("/repos/wt missing café-\u{FFFD}".to_owned()),
                    name: "wt missing café-\u{FFFD}".to_owned(),
                    head: None,
                    branch: None,
                    branch_ref: None,
                    is_detached: true,
                    is_bare: false,
                    is_locked: false,
                    lock_reason: None,
                    is_missing: true,
                    missing_reason: Some("gitdir file points to non-existent location".to_owned()),
                    is_current: false,
                },
            ]
        );
    }

    #[test]
    fn parses_bare_and_reasonless_flags_and_rejects_missing_header() {
        let raw = b"worktree /repos/bare.git\0bare\0locked\0prunable\0";
        let parsed = parse_worktree_list_porcelain_z(raw).expect("parse bare");
        assert_eq!(parsed.len(), 1);
        assert!(parsed[0].info.is_bare);
        assert!(parsed[0].info.is_locked);
        assert_eq!(parsed[0].info.lock_reason, None);
        assert!(parsed[0].info.is_missing);
        assert_eq!(parsed[0].info.missing_reason, None);

        let malformed = b"HEAD 1111111111111111111111111111111111111111\0\0";
        assert!(parse_worktree_list_porcelain_z(malformed).is_err());
    }

    #[test]
    fn parses_scoped_config_keeping_last_local_or_worktree_value() {
        assert_eq!(parse_scoped_config_last_value(b""), None);
        assert_eq!(
            parse_scoped_config_last_value(b"global\0/global/path\0command\0/cmd/path\0"),
            None
        );
        assert_eq!(
            parse_scoped_config_last_value(
                b"global\0/global\0local\0/shared\0worktree\0/primary\0command\0/cmd\0"
            ),
            Some(b"/primary".to_vec())
        );
        assert_eq!(
            parse_scoped_config_last_value(b"local\0/shared\0worktree\0\0"),
            Some(Vec::new())
        );
    }
}
