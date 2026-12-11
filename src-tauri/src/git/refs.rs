use std::collections::{BTreeSet, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::history::is_valid_commit_oid;
use crate::git::runner::{GitRunMode, ProcessRunner};

const FOR_EACH_REF_FORMAT: &str = concat!(
    "--format=",
    "%(refname)%00",
    "%(objecttype)%00",
    "%(objectname)%00",
    "%(*objecttype)%00",
    "%(*objectname)%00",
    "%(symref)%00",
    "%(upstream)%00",
    "%(upstream:short)%00",
    "%(upstream:remotename)%00",
    "%(upstream:remoteref)"
);
const FOR_EACH_REF_FIELDS: usize = 10;

/// Upstream tracking reference attached to a local branch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BranchUpstream {
    pub ref_name: String,
    pub short_name: String,
    pub remote_name: Option<String>,
    pub remote_ref: Option<String>,
}

/// Local branch ref under `refs/heads/`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LocalBranchRef {
    pub name: String,
    pub ref_name: String,
    pub target: String,
    pub upstream: Option<BranchUpstream>,
    pub is_lossy_name: bool,
}

/// Remote-tracking branch ref under `refs/remotes/`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBranchRef {
    pub name: String,
    pub ref_name: String,
    pub remote: String,
    pub branch: String,
    pub target: String,
    pub is_default: bool,
    pub is_lossy_name: bool,
}

/// Tag ref under `refs/tags/` resolved to its target commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TagRef {
    pub name: String,
    pub ref_name: String,
    pub target: String,
    pub is_annotated: bool,
}

/// Current state of `HEAD`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum HeadState {
    #[serde(rename_all = "camelCase")]
    Branch {
        name: String,
        ref_name: String,
        commit: String,
        is_lossy_name: bool,
    },
    #[serde(rename_all = "camelCase")]
    Detached { commit: String },
    #[serde(rename_all = "camelCase")]
    Unborn { name: String, ref_name: String },
}

/// Snapshot of `HEAD` and branch/tag refs in a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryRefs {
    pub head: HeadState,
    pub local_branches: Vec<LocalBranchRef>,
    pub remote_branches: Vec<RemoteBranchRef>,
    pub tags: Vec<TagRef>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ParsedLocalBranch {
    pub(crate) branch: LocalBranchRef,
    pub(crate) raw_ref_name: Vec<u8>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct ParsedForEachRef {
    pub(crate) local_branches: Vec<ParsedLocalBranch>,
    pub(crate) remote_branches: Vec<RemoteBranchRef>,
    pub(crate) tags: Vec<TagRef>,
    pub(crate) has_stash_ref: bool,
}

pub(crate) fn parse_remote_names_from_config_z(bytes: &[u8]) -> Vec<String> {
    let mut names = BTreeSet::new();
    for entry in bytes.split(|&byte| byte == b'\0') {
        if entry.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(entry);
        let Some(rest) = text.strip_prefix("remote.") else {
            continue;
        };
        let remote_name = rest
            .strip_suffix(".url")
            .or_else(|| rest.strip_suffix(".fetch"));
        if let Some(name) = remote_name
            && !name.is_empty()
        {
            names.insert(name.to_owned());
        }
    }

    let mut ordered: Vec<String> = names.into_iter().collect();
    // Match longest remote names first so remotes containing `/` win over shorter prefixes.
    ordered.sort_by(|left, right| right.len().cmp(&left.len()).then_with(|| left.cmp(right)));
    ordered
}

fn parse_tag_entry(
    tag_name: &str,
    ref_name: String,
    object_type: &str,
    object_name: String,
    peeled_type: &str,
    peeled_name: String,
) -> Option<TagRef> {
    if object_type == "commit" && is_valid_commit_oid(&object_name) {
        return Some(TagRef {
            name: tag_name.to_owned(),
            ref_name,
            target: object_name,
            is_annotated: false,
        });
    }
    if object_type == "tag" && peeled_type == "commit" && is_valid_commit_oid(&peeled_name) {
        return Some(TagRef {
            name: tag_name.to_owned(),
            ref_name,
            target: peeled_name,
            is_annotated: true,
        });
    }
    None
}

pub(crate) fn parse_for_each_ref(
    bytes: &[u8],
    configured_remotes: &[String],
) -> Result<ParsedForEachRef, CommandError> {
    let mut parsed = ParsedForEachRef::default();
    let mut remote_default_targets = HashSet::new();

    for line in bytes.split(|&byte| byte == b'\n') {
        if line.is_empty() {
            continue;
        }

        let fields: Vec<&[u8]> = line.split(|&byte| byte == b'\0').collect();
        if fields.len() != FOR_EACH_REF_FIELDS {
            return Err(CommandError::internal(format!(
                "Unexpected git for-each-ref field count: {} (expected {FOR_EACH_REF_FIELDS}).",
                fields.len()
            )));
        }

        let ref_name = decode_field(fields[0]);
        let object_type = decode_field(fields[1]);
        let object_name = decode_field(fields[2]);
        let peeled_type = decode_field(fields[3]);
        let peeled_name = decode_field(fields[4]);
        let symref = decode_field(fields[5]);

        if ref_name == "refs/stash" {
            parsed.has_stash_ref = true;
            continue;
        }

        if let Some(branch_name) = ref_name.strip_prefix("refs/heads/") {
            if !symref.is_empty() {
                continue;
            }
            let Some(target) =
                resolve_commit_target(&object_type, &object_name, &peeled_type, &peeled_name)
            else {
                continue;
            };
            let upstream = parse_upstream(
                decode_field(fields[6]),
                decode_field(fields[7]),
                decode_field(fields[8]),
                decode_field(fields[9]),
            );
            parsed.local_branches.push(ParsedLocalBranch {
                branch: LocalBranchRef {
                    name: branch_name.to_owned(),
                    ref_name,
                    target,
                    upstream,
                    is_lossy_name: std::str::from_utf8(fields[0]).is_err(),
                },
                raw_ref_name: fields[0].to_vec(),
            });
            continue;
        }

        if let Some(remote_full_name) = ref_name.strip_prefix("refs/remotes/") {
            let (remote, branch) = split_remote_and_branch(remote_full_name, configured_remotes);
            if !symref.is_empty() {
                if branch == "HEAD" {
                    remote_default_targets.insert(symref);
                }
                continue;
            }
            let Some(target) =
                resolve_commit_target(&object_type, &object_name, &peeled_type, &peeled_name)
            else {
                continue;
            };
            parsed.remote_branches.push(RemoteBranchRef {
                name: remote_full_name.to_owned(),
                ref_name,
                remote,
                branch,
                target,
                is_default: false,
                is_lossy_name: std::str::from_utf8(fields[0]).is_err(),
            });
            continue;
        }

        if let Some(tag_name) = ref_name.strip_prefix("refs/tags/")
            && let Some(tag) = parse_tag_entry(
                tag_name,
                ref_name.clone(),
                &object_type,
                object_name,
                &peeled_type,
                peeled_name,
            )
        {
            parsed.tags.push(tag);
        }
    }

    for remote_branch in &mut parsed.remote_branches {
        if remote_default_targets.contains(&remote_branch.ref_name) {
            remote_branch.is_default = true;
        }
    }

    Ok(parsed)
}

pub(crate) fn read_configured_remotes(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Vec<String>, CommandError> {
    let output = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        [
            "config",
            "--null",
            "--name-only",
            "--get-regexp",
            r"^remote\..*\.(url|fetch)$",
        ],
    )?;

    if output.success {
        return Ok(parse_remote_names_from_config_z(&output.stdout));
    }

    // `git config --get-regexp` exits with 1 when no remote section matches.
    if output.exit_code == Some(1) {
        return Ok(Vec::new());
    }

    Err(CommandError::from_git_failure(
        output.command,
        output.exit_code,
        &output.stdout,
        &output.stderr,
        crate::git::error::FailureClass::Other,
    ))
}

pub(crate) fn read_refs(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<(RepositoryRefs, bool), CommandError> {
    let configured_remotes = read_configured_remotes(runner, repo_path)?;
    let refs_output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        [
            "for-each-ref",
            FOR_EACH_REF_FORMAT,
            "refs/heads",
            "refs/remotes",
            "refs/tags",
            "refs/stash",
        ],
    )?;

    let parsed = parse_for_each_ref(&refs_output.stdout, &configured_remotes)?;
    let head = read_head_state(runner, repo_path, &parsed.local_branches)?;
    let local_branches = parsed
        .local_branches
        .into_iter()
        .map(|entry| entry.branch)
        .collect();

    Ok((
        RepositoryRefs {
            head,
            local_branches,
            remote_branches: parsed.remote_branches,
            tags: parsed.tags,
        },
        parsed.has_stash_ref,
    ))
}

pub(crate) fn has_stash_ref(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<bool, CommandError> {
    let output = runner.run_git(
        repo_path,
        GitRunMode::Read,
        ["for-each-ref", "--format=%(refname)", "refs/stash"],
    )?;
    Ok(output
        .stdout
        .split(|&byte| byte == b'\n')
        .any(|line| line == b"refs/stash"))
}

fn find_local_branch_by_raw_ref<'a>(
    local_branches: &'a [ParsedLocalBranch],
    raw_ref_bytes: &[u8],
) -> Option<&'a LocalBranchRef> {
    local_branches
        .iter()
        .find(|entry| entry.raw_ref_name.as_slice() == raw_ref_bytes)
        .map(|entry| &entry.branch)
}

fn read_head_state(
    runner: &ProcessRunner,
    repo_path: &Path,
    local_branches: &[ParsedLocalBranch],
) -> Result<HeadState, CommandError> {
    let symref = runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        ["symbolic-ref", "--quiet", "HEAD"],
    )?;

    if symref.success {
        let raw_ref_bytes = symref.stdout.strip_suffix(b"\n").unwrap_or(&symref.stdout);
        let is_lossy_name = std::str::from_utf8(raw_ref_bytes).is_err();
        let ref_name = String::from_utf8_lossy(raw_ref_bytes).into_owned();
        let name = ref_name
            .strip_prefix("refs/heads/")
            .unwrap_or(&ref_name)
            .to_owned();

        if let Some(branch) = find_local_branch_by_raw_ref(local_branches, raw_ref_bytes) {
            return Ok(HeadState::Branch {
                name,
                ref_name,
                commit: branch.target.clone(),
                is_lossy_name,
            });
        }

        let resolved = runner.run_git_output(
            repo_path,
            GitRunMode::Read,
            ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        )?;
        if resolved.success {
            let commit = decode_trimmed_line(&resolved.stdout);
            if is_valid_commit_oid(&commit) {
                return Ok(HeadState::Branch {
                    name,
                    ref_name,
                    commit,
                    is_lossy_name,
                });
            }
        } else if resolved.exit_code != Some(1) {
            return Err(CommandError::from_git_failure(
                resolved.command,
                resolved.exit_code,
                &resolved.stdout,
                &resolved.stderr,
                crate::git::error::FailureClass::Other,
            ));
        }

        return Ok(HeadState::Unborn { name, ref_name });
    }

    if symref.exit_code == Some(1) {
        let commit_out = runner.run_git(
            repo_path,
            GitRunMode::Read,
            ["rev-parse", "--verify", "HEAD^{commit}"],
        )?;
        let commit = decode_trimmed_line(&commit_out.stdout);
        return Ok(HeadState::Detached { commit });
    }

    Err(CommandError::from_git_failure(
        symref.command,
        symref.exit_code,
        &symref.stdout,
        &symref.stderr,
        crate::git::error::FailureClass::Other,
    ))
}

fn decode_field(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn decode_trimmed_line(bytes: &[u8]) -> String {
    let trimmed = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    String::from_utf8_lossy(trimmed).into_owned()
}

fn resolve_commit_target(
    object_type: &str,
    object_name: &str,
    peeled_type: &str,
    peeled_name: &str,
) -> Option<String> {
    if object_type == "commit" && is_valid_commit_oid(object_name) {
        Some(object_name.to_owned())
    } else if peeled_type == "commit" && is_valid_commit_oid(peeled_name) {
        Some(peeled_name.to_owned())
    } else {
        None
    }
}

fn parse_upstream(
    ref_name: String,
    short_name: String,
    remote_name: String,
    remote_ref: String,
) -> Option<BranchUpstream> {
    if ref_name.is_empty() {
        return None;
    }
    Some(BranchUpstream {
        ref_name,
        short_name,
        remote_name: (!remote_name.is_empty()).then_some(remote_name),
        remote_ref: (!remote_ref.is_empty()).then_some(remote_ref),
    })
}

fn split_remote_and_branch(
    remote_full_name: &str,
    configured_remotes: &[String],
) -> (String, String) {
    for remote in configured_remotes {
        if let Some(after_remote) = remote_full_name.strip_prefix(remote)
            && let Some(branch) = after_remote.strip_prefix('/')
        {
            return (remote.clone(), branch.to_owned());
        }
    }

    match remote_full_name.split_once('/') {
        Some((remote, branch)) => (remote.to_owned(), branch.to_owned()),
        None => (remote_full_name.to_owned(), String::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_remote_names_from_config_null_output_longest_first() {
        let raw = b"remote.origin.url\0remote.origin.fetch\0remote.team/up.stream.url\0remote.team/up.stream.fetch\0";
        let remotes = parse_remote_names_from_config_z(raw);
        assert_eq!(
            remotes,
            vec!["team/up.stream".to_owned(), "origin".to_owned()]
        );
    }

    #[test]
    fn parses_recorded_for_each_ref_including_slash_remotes_tags_and_stash() {
        let configured_remotes = vec!["team/up.stream".to_owned(), "origin".to_owned()];
        let lines = [
            "refs/heads/feature/café\0commit\x001111111111111111111111111111111111111111\0\0\0\0refs/remotes/origin/feature/café\0origin/feature/café\0origin\0refs/heads/feature/café",
            "refs/heads/local-only\0commit\x002222222222222222222222222222222222222222\0\0\0\0\0\0\0",
            "refs/remotes/origin/HEAD\0commit\x001111111111111111111111111111111111111111\0\0\0refs/remotes/origin/main\0\0\0\0",
            "refs/remotes/origin/main\0commit\x001111111111111111111111111111111111111111\0\0\0\0\0\0\0",
            "refs/remotes/team/up.stream/topic/a\0commit\x003333333333333333333333333333333333333333\0\0\0\0\0\0\0",
            "refs/tags/v1.0.0\0tag\09999999999999999999999999999999999999999\0commit\x001111111111111111111111111111111111111111\0\0\0\0\0",
            "refs/tags/light\0commit\x002222222222222222222222222222222222222222\0\0\0\0\0\0\0",
            "refs/tags/blob-tag\0blob\x004444444444444444444444444444444444444444\0\0\0\0\0\0\0",
            "refs/stash\0commit\x005555555555555555555555555555555555555555\0\0\0\0\0\0\0",
        ];
        let raw = format!("{}\n", lines.join("\n"));

        let parsed = parse_for_each_ref(raw.as_bytes(), &configured_remotes)
            .expect("parse recorded for-each-ref");

        assert!(parsed.has_stash_ref);
        let local_branches: Vec<LocalBranchRef> = parsed
            .local_branches
            .into_iter()
            .map(|entry| entry.branch)
            .collect();
        assert_eq!(
            local_branches,
            vec![
                LocalBranchRef {
                    name: "feature/café".to_owned(),
                    ref_name: "refs/heads/feature/café".to_owned(),
                    target: "1111111111111111111111111111111111111111".to_owned(),
                    upstream: Some(BranchUpstream {
                        ref_name: "refs/remotes/origin/feature/café".to_owned(),
                        short_name: "origin/feature/café".to_owned(),
                        remote_name: Some("origin".to_owned()),
                        remote_ref: Some("refs/heads/feature/café".to_owned()),
                    }),
                    is_lossy_name: false,
                },
                LocalBranchRef {
                    name: "local-only".to_owned(),
                    ref_name: "refs/heads/local-only".to_owned(),
                    target: "2222222222222222222222222222222222222222".to_owned(),
                    upstream: None,
                    is_lossy_name: false,
                },
            ]
        );
        assert_eq!(
            parsed.remote_branches,
            vec![
                RemoteBranchRef {
                    name: "origin/main".to_owned(),
                    ref_name: "refs/remotes/origin/main".to_owned(),
                    remote: "origin".to_owned(),
                    branch: "main".to_owned(),
                    target: "1111111111111111111111111111111111111111".to_owned(),
                    is_default: true,
                    is_lossy_name: false,
                },
                RemoteBranchRef {
                    name: "team/up.stream/topic/a".to_owned(),
                    ref_name: "refs/remotes/team/up.stream/topic/a".to_owned(),
                    remote: "team/up.stream".to_owned(),
                    branch: "topic/a".to_owned(),
                    target: "3333333333333333333333333333333333333333".to_owned(),
                    is_default: false,
                    is_lossy_name: false,
                },
            ]
        );
        assert_eq!(
            parsed.tags,
            vec![
                TagRef {
                    name: "v1.0.0".to_owned(),
                    ref_name: "refs/tags/v1.0.0".to_owned(),
                    target: "1111111111111111111111111111111111111111".to_owned(),
                    is_annotated: true,
                },
                TagRef {
                    name: "light".to_owned(),
                    ref_name: "refs/tags/light".to_owned(),
                    target: "2222222222222222222222222222222222222222".to_owned(),
                    is_annotated: false,
                },
            ]
        );
    }

    #[test]
    fn matches_non_utf8_head_branch_by_raw_ref_bytes() {
        let mut raw = Vec::new();
        raw.extend_from_slice(b"refs/heads/topic-\xfe\0commit\x001111111111111111111111111111111111111111\0\0\0\0\0\0\0\n");
        raw.extend_from_slice(b"refs/heads/topic-\xff\0commit\x002222222222222222222222222222222222222222\0\0\0\0\0\0\0\n");
        raw.extend_from_slice("refs/heads/topic-\u{FFFD}\0commit\x003333333333333333333333333333333333333333\0\0\0\0\0\0\0\n".as_bytes());
        raw.extend_from_slice(b"refs/remotes/origin/bad-\xfe\0commit\x004444444444444444444444444444444444444444\0\0\0\0\0\0\0\n");
        raw.extend_from_slice("refs/remotes/origin/literal-\u{FFFD}\0commit\x005555555555555555555555555555555555555555\0\0\0\0\0\0\0\n".as_bytes());

        let parsed =
            parse_for_each_ref(&raw, &["origin".to_owned()]).expect("parse non-utf8 branch refs");
        let matched =
            find_local_branch_by_raw_ref(&parsed.local_branches, b"refs/heads/topic-\xff")
                .expect("must match exact 0xff branch");
        assert_eq!(matched.target, "2222222222222222222222222222222222222222");
        assert!(parsed.local_branches[0].branch.is_lossy_name);
        assert!(parsed.local_branches[1].branch.is_lossy_name);
        assert!(!parsed.local_branches[2].branch.is_lossy_name);
        assert!(parsed.remote_branches[0].is_lossy_name);
        assert!(!parsed.remote_branches[1].is_lossy_name);
    }

    #[test]
    fn preserves_non_symbolic_remote_head_ref() {
        let configured_remotes = vec!["origin".to_owned()];
        let raw = b"refs/remotes/origin/HEAD\0commit\x001111111111111111111111111111111111111111\0\0\0\0\0\0\0\n";
        let parsed =
            parse_for_each_ref(raw, &configured_remotes).expect("parse non-symbolic remote HEAD");
        assert_eq!(
            parsed.remote_branches,
            vec![RemoteBranchRef {
                name: "origin/HEAD".to_owned(),
                ref_name: "refs/remotes/origin/HEAD".to_owned(),
                remote: "origin".to_owned(),
                branch: "HEAD".to_owned(),
                target: "1111111111111111111111111111111111111111".to_owned(),
                is_default: false,
                is_lossy_name: false,
            }]
        );
    }

    #[test]
    fn rejects_for_each_ref_with_wrong_field_count() {
        let malformed = b"refs/heads/main\0commit\x001111111111111111111111111111111111111111\n";
        assert!(parse_for_each_ref(malformed, &[]).is_err());
    }
}
