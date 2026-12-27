use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ffi::OsStr;
use std::fmt::Write as _;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::history::is_valid_commit_oid;
use crate::git::refs::{self, RepositoryRefs};
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::shell_env::ExecutableKind;

mod avatars;

pub(crate) const MAX_BRANCHES_PER_GRAPHQL_BATCH: usize = 100;
const GITHUB_HOST: &str = "github.com";
const GITHUB_URL_PREFIX: &str = "https://github.com/";

/// State of a GitHub pull request displayed on branch labels (AC-047).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PullRequestState {
    Open,
    Draft,
    Merged,
    Closed,
}

impl PullRequestState {
    const fn is_active(self) -> bool {
        matches!(self, Self::Open | Self::Draft)
    }

    const fn requires_tip_containment(self) -> bool {
        matches!(self, Self::Merged | Self::Closed)
    }
}

/// Selected GitHub pull request summary for a branch name (D1, ordered output for `I-021`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestSummary {
    pub number: u32,
    pub state: PullRequestState,
    pub head_ref_oid: String,
    pub updated_at: String,
    pub url: String,
}

/// Visible pull request badge and merged-branch cleanup eligibility for one ref (AC-047, AC-050, AC-076).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BranchPullRequestBadge {
    pub number: u32,
    pub state: PullRequestState,
    pub head_ref_oid: String,
    pub updated_at: String,
    pub url: String,
    pub evaluated_tip: String,
    pub can_offer_cleanup: bool,
}

/// Reason GitHub pull request status is unavailable (AC-049).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[expect(
    clippy::enum_variant_names,
    reason = "IPC contract uses explicit ghMissing/ghLoggedOut/ghFailed variants"
)]
pub enum PullRequestUnavailableReason {
    GhMissing,
    GhLoggedOut,
    GhFailed,
}

/// Result of looking up GitHub pull requests for an open repository tab.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum PullRequestLookupResult {
    NoGitHubRemote,
    #[serde(rename_all = "camelCase")]
    Unavailable {
        reason: PullRequestUnavailableReason,
        message: String,
        fix_command: String,
        details: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Ready {
        remote_name: String,
        owner: String,
        repo: String,
        by_branch: BTreeMap<String, PullRequestSummary>,
        badges_by_ref: BTreeMap<String, BranchPullRequestBadge>,
        /// Avatar image URL by commit author email (`%ae`), from GitHub or Gravatar.
        avatars_by_email: BTreeMap<String, String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GitHubRemote {
    pub(crate) name: String,
    pub(crate) owner: String,
    pub(crate) repo: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawGraphQlResponse<T> {
    #[serde(default = "Option::default")]
    data: Option<RawGraphQlData<T>>,
    #[serde(default)]
    errors: Vec<RawGraphQlError>,
}

#[derive(Debug, Deserialize)]
struct RawGraphQlData<T> {
    #[serde(default = "Option::default")]
    repository: Option<BTreeMap<String, Option<T>>>,
}

#[derive(Debug, Deserialize)]
struct RawGraphQlError {
    #[serde(default)]
    message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPageInfo {
    #[serde(default)]
    has_next_page: bool,
    #[serde(default)]
    end_cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPullRequestConnection {
    #[serde(default)]
    page_info: Option<RawPageInfo>,
    #[serde(default)]
    nodes: Vec<Option<RawPullRequestNode>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPullRequestNode {
    #[serde(default)]
    number: Option<u32>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    is_draft: Option<bool>,
    #[serde(default)]
    head_ref_oid: Option<String>,
    #[serde(default)]
    is_cross_repository: Option<bool>,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawGhAuthStatus {
    #[serde(default)]
    hosts: HashMap<String, Vec<RawGhHostAccount>>,
}

#[derive(Debug, Deserialize)]
struct RawGhHostAccount {
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

fn is_valid_github_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && !segment.chars().any(char::is_whitespace)
        && !segment.chars().any(char::is_control)
}

fn strip_user_and_port(host_part: &str) -> &str {
    let without_user = host_part
        .rsplit_once('@')
        .map_or(host_part, |(_, host)| host);
    without_user
        .split_once(':')
        .map_or(without_user, |(host, _)| host)
}

fn extract_owner_repo(path_part: &str) -> Option<(String, String)> {
    let trimmed = path_part
        .trim()
        .trim_start_matches('/')
        .trim_end_matches('/');
    let without_git = trimmed.strip_suffix(".git").unwrap_or(trimmed);
    let (owner, rest) = without_git.split_once('/')?;
    if rest.contains('/') {
        return None;
    }
    let repo = rest.trim_end_matches('/');
    if !is_valid_github_segment(owner) || !is_valid_github_segment(repo) {
        return None;
    }
    Some((owner.to_owned(), repo.to_owned()))
}

/// Parses a `github.com` remote URL (HTTPS, HTTP, SSH, git, or SCP-like syntax)
/// into `(owner, repo)`. Rejects GitHub Enterprise and non-`github.com` hosts (D1).
#[must_use]
pub(crate) fn parse_github_remote_url(raw_url: &str) -> Option<(String, String)> {
    let url = raw_url.trim();
    if url.is_empty() {
        return None;
    }

    if let Some((_, after_scheme)) = url.split_once("://") {
        let lower_scheme = url
            .split_once("://")
            .map(|(scheme, _)| scheme.to_ascii_lowercase())?;
        if !matches!(lower_scheme.as_str(), "https" | "http" | "ssh" | "git") {
            return None;
        }
        let (authority, path_part) = after_scheme.split_once('/')?;
        let host = strip_user_and_port(authority);
        if !host.eq_ignore_ascii_case(GITHUB_HOST) {
            return None;
        }
        return extract_owner_repo(path_part);
    }

    // Reject local paths like `/tmp/repo`, `C:\...`, or `mirrors/git@github.com:org/repo.git`.
    if url.starts_with('/') || url.starts_with("./") || url.starts_with("../") {
        return None;
    }

    let (host_part, path_part) = url.split_once(':')?;
    if host_part.contains('/') || host_part.contains('\\') {
        return None;
    }
    let host = host_part.rsplit_once('@').map_or(host_part, |(_, h)| h);
    if !host.eq_ignore_ascii_case(GITHUB_HOST) {
        return None;
    }
    extract_owner_repo(path_part)
}

/// Selects the GitHub remote to query: `origin` when it points to `github.com`,
/// otherwise the first `github.com` remote in `git remote` order (D1).
#[cfg(test)]
#[must_use]
pub(crate) fn select_github_remote(remotes: &[(String, String)]) -> Option<GitHubRemote> {
    if let Some((name, url)) = remotes.iter().find(|(name, _)| name == "origin")
        && let Some((owner, repo)) = parse_github_remote_url(url)
    {
        return Some(GitHubRemote {
            name: name.clone(),
            owner,
            repo,
        });
    }

    for (name, url) in remotes {
        if name == "origin" {
            continue;
        }
        if let Some((owner, repo)) = parse_github_remote_url(url) {
            return Some(GitHubRemote {
                name: name.clone(),
                owner,
                repo,
            });
        }
    }

    None
}

fn read_remote_url(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote_name: &OsStr,
) -> Option<String> {
    let output = runner
        .run_git_output(
            repo_path,
            GitRunMode::Read,
            [
                OsStr::new("remote"),
                OsStr::new("get-url"),
                OsStr::new("--"),
                remote_name,
            ],
        )
        .ok()?;
    if !output.success {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if text.is_empty() { None } else { Some(text) }
}

fn trim_remote_line_bytes(line: &[u8]) -> &[u8] {
    let mut start = 0;
    let mut end = line.len();
    while start < end && line[start].is_ascii_whitespace() {
        start += 1;
    }
    while end > start && line[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    &line[start..end]
}

pub(crate) fn resolve_github_remote(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<Option<GitHubRemote>, CommandError> {
    let output = runner.run_git(repo_path, GitRunMode::Read, ["remote"])?;
    let remote_names: Vec<&[u8]> = output
        .stdout
        .split(|byte| *byte == b'\n')
        .map(trim_remote_line_bytes)
        .filter(|name| !name.is_empty())
        .collect();

    if remote_names.contains(&b"origin".as_slice())
        && let Some(url) = read_remote_url(runner, repo_path, OsStr::new("origin"))
        && let Some((owner, repo)) = parse_github_remote_url(&url)
    {
        return Ok(Some(GitHubRemote {
            name: "origin".to_owned(),
            owner,
            repo,
        }));
    }

    for name_bytes in remote_names {
        if name_bytes == b"origin" {
            continue;
        }
        if let Some(url) = read_remote_url(runner, repo_path, OsStr::from_bytes(name_bytes))
            && let Some((owner, repo)) = parse_github_remote_url(&url)
        {
            return Ok(Some(GitHubRemote {
                name: String::from_utf8_lossy(name_bytes).into_owned(),
                owner,
                repo,
            }));
        }
    }

    Ok(None)
}

/// Builds a GraphQL query with separate open and closed/merged aliased
/// `pullRequests(headRefName: $bN)` fields per branch index so active PRs are
/// never shadowed by 100+ closed/merged PRs. Branch names never appear in the query text (D1).
#[must_use]
pub(crate) fn build_graphql_batch_query(batch_len: usize) -> String {
    let mut query = String::from("query($owner: String!, $name: String!");
    for index in 0..batch_len {
        let _ = write!(query, ", $b{index}: String!");
    }
    query.push_str(") { repository(owner: $owner, name: $name) { ");
    for index in 0..batch_len {
        let _ = write!(
            query,
            "o{index}: pullRequests(headRefName: $b{index}, states: [OPEN], first: 100, orderBy: {{field: UPDATED_AT, direction: DESC}}) {{ pageInfo {{ hasNextPage endCursor }} nodes {{ number state isDraft headRefOid isCrossRepository updatedAt url }} }} c{index}: pullRequests(headRefName: $b{index}, states: [MERGED, CLOSED], first: 100, orderBy: {{field: UPDATED_AT, direction: DESC}}) {{ pageInfo {{ hasNextPage endCursor }} nodes {{ number state isDraft headRefOid isCrossRepository updatedAt url }} }} "
        );
    }
    query.push_str("} }");
    query
}

fn build_graphql_cursor_query(batch_len: usize, states: &str) -> String {
    let mut query = String::from("query($owner: String!, $name: String!");
    for index in 0..batch_len {
        let _ = write!(query, ", $b{index}: String!, $after{index}: String!");
    }
    query.push_str(") { repository(owner: $owner, name: $name) { ");
    for index in 0..batch_len {
        let _ = write!(
            query,
            "p{index}: pullRequests(headRefName: $b{index}, states: [{states}], first: 100, after: $after{index}, orderBy: {{field: UPDATED_AT, direction: DESC}}) {{ pageInfo {{ hasNextPage endCursor }} nodes {{ number state isDraft headRefOid isCrossRepository updatedAt url }} }} "
        );
    }
    query.push_str("} }");
    query
}

fn parse_rfc3339_utc_seconds(timestamp: &str) -> Option<i64> {
    let bytes = timestamp.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    let date_part = timestamp.get(0..10)?;
    let sep = *bytes.get(10)?;
    if sep != b'T' && sep != b't' {
        return None;
    }
    let year: i64 = date_part.get(0..4)?.parse().ok()?;
    let month: i64 = date_part.get(5..7)?.parse().ok()?;
    let day: i64 = date_part.get(8..10)?.parse().ok()?;
    if bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }

    let time_and_tz = timestamp.get(11..)?;
    let hour: i64 = time_and_tz.get(0..2)?.parse().ok()?;
    let minute: i64 = time_and_tz.get(3..5)?.parse().ok()?;
    let second: i64 = time_and_tz.get(6..8)?.parse().ok()?;
    if time_and_tz.as_bytes().get(2) != Some(&b':') || time_and_tz.as_bytes().get(5) != Some(&b':')
    {
        return None;
    }

    let mut rest = time_and_tz.get(8..)?;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        rest = after_dot.get(frac_len..)?;
    }

    let offset_seconds = if rest.eq_ignore_ascii_case("Z") {
        0_i64
    } else if rest.len() == 6 && rest.as_bytes().get(3) == Some(&b':') {
        let sign = match rest.as_bytes().first() {
            Some(b'+') => 1_i64,
            Some(b'-') => -1_i64,
            _ => return None,
        };
        let off_h: i64 = rest.get(1..3)?.parse().ok()?;
        let off_m: i64 = rest.get(4..6)?.parse().ok()?;
        sign * (off_h * 3600 + off_m * 60)
    } else {
        return None;
    };

    // Howard Hinnant's civil-from-days / days-from-civil algorithm.
    let adjusted_year = year - i64::from(month <= 2);
    let era = adjusted_year.div_euclid(400);
    let yoe = adjusted_year.rem_euclid(400);
    let adjusted_month = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * adjusted_month + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hour * 3600 + minute * 60 + second - offset_seconds)
}

fn compare_pull_request_priority(
    left: &PullRequestSummary,
    right: &PullRequestSummary,
) -> Ordering {
    left.state
        .is_active()
        .cmp(&right.state.is_active())
        .then_with(|| {
            match (
                parse_rfc3339_utc_seconds(&left.updated_at),
                parse_rfc3339_utc_seconds(&right.updated_at),
            ) {
                (Some(lhs), Some(rhs)) => lhs.cmp(&rhs),
                _ => left.updated_at.cmp(&right.updated_at),
            }
        })
        .then_with(|| left.number.cmp(&right.number))
}

fn normalize_pull_request_node(node: RawPullRequestNode) -> Option<PullRequestSummary> {
    if node.is_cross_repository.unwrap_or(false) {
        return None;
    }
    let number = node.number.filter(|value| *value > 0)?;
    let head_ref_oid = node
        .head_ref_oid
        .map(|oid| oid.trim().to_owned())
        .filter(|oid| !oid.is_empty())?;
    let url = node
        .url
        .map(|value| value.trim().to_owned())
        .filter(|value| value.starts_with(GITHUB_URL_PREFIX))?;
    let updated_at = node.updated_at.unwrap_or_default();
    let state = match (
        node.state
            .as_deref()
            .map(str::to_ascii_uppercase)
            .as_deref(),
        node.is_draft.unwrap_or(false),
    ) {
        (Some("OPEN"), true) => PullRequestState::Draft,
        (Some("OPEN"), false) => PullRequestState::Open,
        (Some("MERGED"), _) => PullRequestState::Merged,
        (Some("CLOSED"), _) => PullRequestState::Closed,
        _ => return None,
    };

    Some(PullRequestSummary {
        number,
        state,
        head_ref_oid,
        updated_at,
        url,
    })
}

#[derive(Debug, Default)]
struct ParsedBatchPage {
    active: BTreeMap<String, PullRequestSummary>,
    history: BTreeMap<String, PullRequestSummary>,
    open_cursors: Vec<(String, String)>,
    closed_cursors: Vec<(String, String)>,
}

fn select_best_from_connection(
    connection: &RawPullRequestConnection,
) -> Option<PullRequestSummary> {
    let mut best: Option<PullRequestSummary> = None;
    for maybe_node in &connection.nodes {
        let Some(node) = maybe_node.as_ref() else {
            continue;
        };
        let Some(candidate) = normalize_pull_request_node(RawPullRequestNode {
            number: node.number,
            state: node.state.clone(),
            is_draft: node.is_draft,
            head_ref_oid: node.head_ref_oid.clone(),
            is_cross_repository: node.is_cross_repository,
            updated_at: node.updated_at.clone(),
            url: node.url.clone(),
        }) else {
            continue;
        };
        let replace = match &best {
            None => true,
            Some(current) => {
                compare_pull_request_priority(&candidate, current) == Ordering::Greater
            }
        };
        if replace {
            best = Some(candidate);
        }
    }
    best
}

fn next_cursor_if_paginating(connection: &RawPullRequestConnection) -> Option<String> {
    let page_info = connection.page_info.as_ref()?;
    if !page_info.has_next_page {
        return None;
    }
    page_info
        .end_cursor
        .as_deref()
        .map(str::trim)
        .filter(|cursor| !cursor.is_empty())
        .map(str::to_owned)
}

fn extract_repository_map(
    bytes: &[u8],
) -> Result<BTreeMap<String, Option<RawPullRequestConnection>>, String> {
    let parsed: RawGraphQlResponse<RawPullRequestConnection> = serde_json::from_slice(bytes)
        .map_err(|error| format!("Failed to parse `gh api graphql` response: {error}"))?;

    if !parsed.errors.is_empty() {
        let messages: Vec<String> = parsed
            .errors
            .into_iter()
            .filter_map(|err| err.message)
            .map(|msg| msg.trim().to_owned())
            .filter(|msg| !msg.is_empty())
            .collect();
        let summary = if messages.is_empty() {
            "GitHub GraphQL API returned errors.".to_owned()
        } else {
            messages.join("; ")
        };
        return Err(summary);
    }

    parsed
        .data
        .and_then(|data| data.repository)
        .ok_or_else(|| "GitHub repository data was missing from the GraphQL response.".to_owned())
}

fn parse_graphql_batch_page(
    bytes: &[u8],
    batch_branches: &[String],
) -> Result<ParsedBatchPage, String> {
    let repository = extract_repository_map(bytes)?;
    let mut page = ParsedBatchPage::default();

    for (index, branch_name) in batch_branches.iter().enumerate() {
        let open_conn = repository
            .get(&format!("o{index}"))
            .and_then(Option::as_ref);
        let closed_conn = repository
            .get(&format!("c{index}"))
            .and_then(Option::as_ref);

        if open_conn.is_some() || closed_conn.is_some() {
            let active_winner = open_conn.and_then(select_best_from_connection);
            if let Some(winner) = active_winner {
                page.active.insert(branch_name.clone(), winner);
                continue;
            }
            if let Some(cursor) = open_conn.and_then(next_cursor_if_paginating) {
                page.open_cursors.push((branch_name.clone(), cursor));
            }
            if let Some(winner) = closed_conn.and_then(select_best_from_connection) {
                page.history.insert(branch_name.clone(), winner);
            } else if let Some(cursor) = closed_conn.and_then(next_cursor_if_paginating) {
                page.closed_cursors.push((branch_name.clone(), cursor));
            }
            continue;
        }

        if let Some(Some(legacy)) = repository.get(&format!("b{index}"))
            && let Some(winner) = select_best_from_connection(legacy)
        {
            if winner.state.is_active() {
                page.active.insert(branch_name.clone(), winner);
            } else {
                page.history.insert(branch_name.clone(), winner);
            }
        }
    }

    Ok(page)
}

/// Parses one `gh api graphql` batch response for `batch_branches` and selects
/// the winning pull request per branch according to D1.
#[cfg(test)]
pub(crate) fn parse_graphql_batch_response(
    bytes: &[u8],
    batch_branches: &[String],
) -> Result<BTreeMap<String, PullRequestSummary>, String> {
    let mut page = parse_graphql_batch_page(bytes, batch_branches)?;
    for (branch, active) in page.active {
        page.history.insert(branch, active);
    }
    Ok(page.history)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GhAuthCheck {
    LoggedIn,
    LoggedOut,
    Inconclusive,
}

fn is_auth_failure_detail(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    [
        "authentication",
        "bad credentials",
        "expired",
        "invalid",
        "not logged",
        "revoked",
        "token",
        "unauthorized",
        "401",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn check_gh_auth_status(runner: &ProcessRunner, repo_path: &Path) -> GhAuthCheck {
    let Ok(output) = runner.run_gh_output(
        repo_path,
        [
            "auth",
            "status",
            "--active",
            "--hostname",
            GITHUB_HOST,
            "--json",
            "hosts",
        ],
    ) else {
        return GhAuthCheck::Inconclusive;
    };
    let Ok(parsed) = serde_json::from_slice::<RawGhAuthStatus>(&output.stdout) else {
        return GhAuthCheck::Inconclusive;
    };
    let Some((_, accounts)) = parsed
        .hosts
        .iter()
        .find(|(host, _)| host.eq_ignore_ascii_case(GITHUB_HOST))
    else {
        return GhAuthCheck::LoggedOut;
    };
    if accounts.is_empty() {
        return GhAuthCheck::LoggedOut;
    }
    if accounts.iter().any(|account| {
        account
            .state
            .as_deref()
            .is_some_and(|state| state.eq_ignore_ascii_case("success"))
    }) {
        return GhAuthCheck::LoggedIn;
    }
    if accounts
        .iter()
        .any(|account| account.error.as_deref().is_some_and(is_auth_failure_detail))
    {
        return GhAuthCheck::LoggedOut;
    }
    GhAuthCheck::Inconclusive
}

fn classify_gh_failure(
    runner: &ProcessRunner,
    repo_path: &Path,
    error: &CommandError,
) -> PullRequestLookupResult {
    let details = (!error.message.trim().is_empty()).then(|| error.message.clone());

    if error.exit_code == Some(4)
        || check_gh_auth_status(runner, repo_path) == GhAuthCheck::LoggedOut
    {
        return PullRequestLookupResult::Unavailable {
            reason: PullRequestUnavailableReason::GhLoggedOut,
            message: "GitHub CLI (gh) is not logged in to github.com.".to_owned(),
            fix_command: "gh auth login".to_owned(),
            details,
        };
    }

    PullRequestLookupResult::Unavailable {
        reason: PullRequestUnavailableReason::GhFailed,
        message: "GitHub pull request lookup failed.".to_owned(),
        fix_command: "gh auth status".to_owned(),
        details,
    }
}

fn is_unsupported_no_lazy_fetch_error(exit_code: Option<i32>, stderr: &[u8]) -> bool {
    exit_code == Some(129)
        || String::from_utf8_lossy(stderr)
            .to_ascii_lowercase()
            .contains("unknown option")
}

fn check_local_commit_objects(
    runner: &ProcessRunner,
    repo_path: &Path,
    oids: &BTreeSet<String>,
) -> HashSet<String> {
    let valid_oids: Vec<&String> = oids.iter().filter(|oid| is_valid_commit_oid(oid)).collect();
    if valid_oids.is_empty() {
        return HashSet::new();
    }

    let mut stdin_buf = String::new();
    for oid in &valid_oids {
        stdin_buf.push_str(oid);
        stdin_buf.push('\n');
    }

    let Ok(output) = runner.run_git_output_with_stdin(
        repo_path,
        GitRunMode::Read,
        ["--no-lazy-fetch", "cat-file", "--batch-check=%(objecttype)"],
        stdin_buf.as_bytes(),
    ) else {
        return HashSet::new();
    };

    let output = if !output.success
        && is_unsupported_no_lazy_fetch_error(output.exit_code, &output.stderr)
    {
        let Ok(fallback) = runner.run_git_output_with_stdin(
            repo_path,
            GitRunMode::Read,
            ["cat-file", "--batch-check=%(objecttype)"],
            stdin_buf.as_bytes(),
        ) else {
            return HashSet::new();
        };
        fallback
    } else {
        output
    };

    if !output.success {
        return HashSet::new();
    }

    let mut present = HashSet::new();
    for (oid, line) in valid_oids
        .into_iter()
        .zip(String::from_utf8_lossy(&output.stdout).lines())
    {
        if line.trim() == "commit" {
            present.insert(oid.clone());
        }
    }
    present
}

fn is_tip_head_or_ancestor(
    runner: &ProcessRunner,
    repo_path: &Path,
    tip: &str,
    head_ref_oid: &str,
    local_commits: &HashSet<String>,
    cache: &mut HashMap<(String, String), bool>,
) -> bool {
    if !local_commits.contains(head_ref_oid) {
        return false;
    }
    if tip == head_ref_oid {
        return true;
    }
    let key = (tip.to_owned(), head_ref_oid.to_owned());
    if let Some(&cached) = cache.get(&key) {
        return cached;
    }
    let contained = match runner.run_git_output(
        repo_path,
        GitRunMode::Read,
        [
            "--no-lazy-fetch",
            "merge-base",
            "--is-ancestor",
            tip,
            head_ref_oid,
        ],
    ) {
        Ok(output)
            if !output.success
                && is_unsupported_no_lazy_fetch_error(output.exit_code, &output.stderr) =>
        {
            runner
                .run_git_output(
                    repo_path,
                    GitRunMode::Read,
                    ["merge-base", "--is-ancestor", tip, head_ref_oid],
                )
                .is_ok_and(|fallback| fallback.success)
        }
        Ok(output) => output.success,
        Err(_) => false,
    };
    cache.insert(key, contained);
    contained
}

fn collect_branch_names_for_lookup(refs: &RepositoryRefs, remote_name: &str) -> Vec<String> {
    let mut names = BTreeSet::new();
    for local in &refs.local_branches {
        if !local.is_lossy_name && !local.name.is_empty() {
            names.insert(local.name.clone());
        }
    }
    for remote in &refs.remote_branches {
        if !remote.is_lossy_name && remote.remote == remote_name && !remote.branch.is_empty() {
            names.insert(remote.branch.clone());
        }
    }
    names.into_iter().collect()
}

fn evaluate_badges_for_refs(
    runner: &ProcessRunner,
    repo_path: &Path,
    refs: &RepositoryRefs,
    remote_name: &str,
    by_branch: &BTreeMap<String, PullRequestSummary>,
) -> BTreeMap<String, BranchPullRequestBadge> {
    let mut oids_to_check = BTreeSet::new();
    for local in &refs.local_branches {
        if !local.is_lossy_name
            && let Some(pr) = by_branch.get(&local.name)
            && pr.state.requires_tip_containment()
        {
            oids_to_check.insert(pr.head_ref_oid.clone());
        }
    }
    for remote in &refs.remote_branches {
        if !remote.is_lossy_name
            && remote.remote == remote_name
            && let Some(pr) = by_branch.get(&remote.branch)
            && pr.state.requires_tip_containment()
        {
            oids_to_check.insert(pr.head_ref_oid.clone());
        }
    }

    let local_commits = check_local_commit_objects(runner, repo_path, &oids_to_check);
    let mut containment_cache = HashMap::new();
    let mut badges_by_ref = BTreeMap::new();

    for local in &refs.local_branches {
        if local.is_lossy_name {
            continue;
        }
        let Some(pr) = by_branch.get(&local.name) else {
            continue;
        };
        let visible = !pr.state.requires_tip_containment()
            || is_tip_head_or_ancestor(
                runner,
                repo_path,
                &local.target,
                &pr.head_ref_oid,
                &local_commits,
                &mut containment_cache,
            );
        if visible {
            badges_by_ref.insert(
                local.ref_name.clone(),
                BranchPullRequestBadge {
                    number: pr.number,
                    state: pr.state,
                    head_ref_oid: pr.head_ref_oid.clone(),
                    updated_at: pr.updated_at.clone(),
                    url: pr.url.clone(),
                    evaluated_tip: local.target.clone(),
                    can_offer_cleanup: pr.state == PullRequestState::Merged,
                },
            );
        }
    }

    for remote in &refs.remote_branches {
        if remote.is_lossy_name || remote.remote != remote_name {
            continue;
        }
        let Some(pr) = by_branch.get(&remote.branch) else {
            continue;
        };
        let visible = !pr.state.requires_tip_containment()
            || is_tip_head_or_ancestor(
                runner,
                repo_path,
                &remote.target,
                &pr.head_ref_oid,
                &local_commits,
                &mut containment_cache,
            );
        if visible {
            badges_by_ref.insert(
                remote.ref_name.clone(),
                BranchPullRequestBadge {
                    number: pr.number,
                    state: pr.state,
                    head_ref_oid: pr.head_ref_oid.clone(),
                    updated_at: pr.updated_at.clone(),
                    url: pr.url.clone(),
                    evaluated_tip: remote.target.clone(),
                    can_offer_cleanup: false,
                },
            );
        }
    }

    badges_by_ref
}

fn gh_failed_result(details: String) -> PullRequestLookupResult {
    PullRequestLookupResult::Unavailable {
        reason: PullRequestUnavailableReason::GhFailed,
        message: "GitHub pull request lookup failed.".to_owned(),
        fix_command: "gh auth status".to_owned(),
        details: Some(details),
    }
}

fn run_graphql_request(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &GitHubRemote,
    query: &str,
    extra_vars: impl Iterator<Item = (String, String)>,
) -> Result<Vec<u8>, Box<PullRequestLookupResult>> {
    let mut args = vec![
        "api".to_owned(),
        "graphql".to_owned(),
        "--hostname".to_owned(),
        GITHUB_HOST.to_owned(),
        "-f".to_owned(),
        format!("query={query}"),
        "-f".to_owned(),
        format!("owner={}", remote.owner),
        "-f".to_owned(),
        format!("name={}", remote.repo),
    ];
    for (key, value) in extra_vars {
        args.push("-f".to_owned());
        args.push(format!("{key}={value}"));
    }
    match runner.run_gh(repo_path, &args) {
        Ok(out) => Ok(out.stdout),
        Err(error) => Err(Box::new(classify_gh_failure(runner, repo_path, &error))),
    }
}

fn paginate_cursors(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &GitHubRemote,
    states: &str,
    mut cursors: Vec<(String, String)>,
    found: &mut BTreeMap<String, PullRequestSummary>,
) -> Result<Vec<String>, Box<PullRequestLookupResult>> {
    const MAX_PAGINATION_ROUNDS: usize = 50;
    let mut rounds = 0;
    while !cursors.is_empty() && rounds < MAX_PAGINATION_ROUNDS {
        rounds += 1;
        let mut next_cursors = Vec::new();
        for chunk in cursors.chunks(MAX_BRANCHES_PER_GRAPHQL_BATCH) {
            let query = build_graphql_cursor_query(chunk.len(), states);
            let vars = chunk
                .iter()
                .enumerate()
                .flat_map(|(index, (branch, after))| {
                    [
                        (format!("b{index}"), branch.clone()),
                        (format!("after{index}"), after.clone()),
                    ]
                });
            let stdout = run_graphql_request(runner, repo_path, remote, &query, vars)?;
            let repository = extract_repository_map(&stdout)
                .map_err(|details| Box::new(gh_failed_result(details)))?;
            for (index, (branch, prev_cursor)) in chunk.iter().enumerate() {
                if found.contains_key(branch) {
                    continue;
                }
                let Some(Some(connection)) = repository.get(&format!("p{index}")) else {
                    continue;
                };
                if let Some(winner) = select_best_from_connection(connection) {
                    found.insert(branch.clone(), winner);
                } else if let Some(next_cursor) = next_cursor_if_paginating(connection)
                    && next_cursor != *prev_cursor
                {
                    next_cursors.push((branch.clone(), next_cursor));
                }
            }
        }
        cursors = next_cursors;
    }
    Ok(cursors.into_iter().map(|(branch, _)| branch).collect())
}

/// Runs GitHub pull request lookup for `repo_path` via `gh api graphql` in
/// batches of at most 100 branches (D1, D6, AC-047, AC-049, AC-050, AC-076).
pub(crate) fn lookup_pull_requests(
    runner: &ProcessRunner,
    repo_path: &Path,
) -> Result<PullRequestLookupResult, CommandError> {
    let Some(remote) = resolve_github_remote(runner, repo_path)? else {
        return Ok(PullRequestLookupResult::NoGitHubRemote);
    };

    if runner.shell_env().executable(ExecutableKind::Gh).is_none() {
        return Ok(PullRequestLookupResult::Unavailable {
            reason: PullRequestUnavailableReason::GhMissing,
            message:
                "GitHub CLI (gh) was not found at launch. Install it, log in, and restart Canopy."
                    .to_owned(),
            fix_command: "brew install gh && gh auth login".to_owned(),
            details: None,
        });
    }

    let (refs, _) = refs::read_refs(runner, repo_path)?;
    let branch_names = collect_branch_names_for_lookup(&refs, &remote.name);
    if branch_names.is_empty() {
        // No remote-tracking branch: no pushed commit to resolve an author from.
        return Ok(PullRequestLookupResult::Ready {
            avatars_by_email: BTreeMap::new(),
            remote_name: remote.name,
            owner: remote.owner,
            repo: remote.repo,
            by_branch: BTreeMap::new(),
            badges_by_ref: BTreeMap::new(),
        });
    }

    let mut active = BTreeMap::new();
    let mut history = BTreeMap::new();
    let mut open_cursors = Vec::new();
    let mut closed_cursors = Vec::new();

    for batch in branch_names.chunks(MAX_BRANCHES_PER_GRAPHQL_BATCH) {
        let query = build_graphql_batch_query(batch.len());
        let vars = batch
            .iter()
            .enumerate()
            .map(|(index, branch)| (format!("b{index}"), branch.clone()));
        let stdout = match run_graphql_request(runner, repo_path, &remote, &query, vars) {
            Ok(out) => out,
            Err(unavailable) => return Ok(*unavailable),
        };
        let page = match parse_graphql_batch_page(&stdout, batch) {
            Ok(page) => page,
            Err(details) => return Ok(gh_failed_result(details)),
        };
        active.extend(page.active);
        history.extend(page.history);
        open_cursors.extend(page.open_cursors);
        closed_cursors.extend(page.closed_cursors);
    }

    let incomplete_open: HashSet<String> = match paginate_cursors(
        runner,
        repo_path,
        &remote,
        "OPEN",
        open_cursors,
        &mut active,
    ) {
        Ok(truncated) => truncated.into_iter().collect(),
        Err(unavailable) => return Ok(*unavailable),
    };
    for branch in &incomplete_open {
        history.remove(branch);
    }

    let remaining_closed: Vec<(String, String)> = closed_cursors
        .into_iter()
        .filter(|(branch, _)| {
            !incomplete_open.contains(branch)
                && !active.contains_key(branch)
                && !history.contains_key(branch)
        })
        .collect();
    if let Err(unavailable) = paginate_cursors(
        runner,
        repo_path,
        &remote,
        "MERGED, CLOSED",
        remaining_closed,
        &mut history,
    ) {
        return Ok(*unavailable);
    }

    let mut by_branch = history;
    by_branch.extend(active);

    let badges_by_ref =
        evaluate_badges_for_refs(runner, repo_path, &refs, &remote.name, &by_branch);

    // Only once `gh` has answered: a failing `gh` would otherwise be called twice.
    Ok(PullRequestLookupResult::Ready {
        avatars_by_email: avatars::lookup_author_avatars(runner, repo_path, &remote),
        remote_name: remote.name,
        owner: remote.owner,
        repo: remote.repo,
        by_branch,
        badges_by_ref,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::{PathSource, ResolvedExecutables, ShellEnv};
    use std::ffi::OsString;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn runner_with_tools(git: Option<PathBuf>, gh: Option<PathBuf>) -> ProcessRunner {
        let env = ShellEnv::with_executables(
            OsString::from("/usr/bin:/bin"),
            PathSource::LoginShell,
            ResolvedExecutables {
                git,
                gh,
                paradev: None,
            },
        );
        ProcessRunner::new(Arc::new(env))
    }

    fn real_git_path() -> PathBuf {
        let detected = ShellEnv::detect();
        detected
            .executable(ExecutableKind::Git)
            .expect("git must exist for integration tests")
            .to_path_buf()
    }

    fn write_fake_gh(dir: &Path, script_body: &str) -> PathBuf {
        let script_path = dir.join("gh");
        fs::write(&script_path, format!("#!/bin/sh\n{script_body}\n")).expect("write fake gh");
        let mut perms = fs::metadata(&script_path)
            .expect("stat fake gh")
            .permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script_path, perms).expect("chmod fake gh");
        script_path
    }

    fn init_repo(runner: &ProcessRunner, dir: &Path) -> String {
        fs::create_dir_all(dir).expect("mkdir repo");
        runner
            .run_git(dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        runner
            .run_git(dir, GitRunMode::Mutation, ["config", "user.name", "Test"])
            .expect("user.name");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "user.email", "test@example.com"],
            )
            .expect("user.email");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "commit.gpgsign", "false"],
            )
            .expect("gpgsign");
        commit_file(runner, dir, "README.md", "base\n", "base commit")
    }

    fn commit_file(
        runner: &ProcessRunner,
        dir: &Path,
        file: &str,
        content: &str,
        msg: &str,
    ) -> String {
        fs::write(dir.join(file), content).expect("write file");
        runner
            .run_git(dir, GitRunMode::Mutation, ["add", file])
            .expect("git add");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["-c", "core.hooksPath=/dev/null", "commit", "-m", msg],
            )
            .expect("git commit");
        let head = runner
            .run_git(dir, GitRunMode::Read, ["rev-parse", "HEAD"])
            .expect("rev-parse HEAD");
        String::from_utf8_lossy(&head.stdout).trim().to_owned()
    }

    #[test]
    fn parses_github_remote_urls_and_rejects_enterprise_or_other_hosts() {
        assert_eq!(
            parse_github_remote_url("https://github.com/g-bastianelli/canopy.git"),
            Some(("g-bastianelli".to_owned(), "canopy".to_owned()))
        );
        assert_eq!(
            parse_github_remote_url("https://token@GITHUB.COM/notom/notom-platform"),
            Some(("notom".to_owned(), "notom-platform".to_owned()))
        );
        assert_eq!(
            parse_github_remote_url("git@github.com:g-bastianelli/canopy.git"),
            Some(("g-bastianelli".to_owned(), "canopy".to_owned()))
        );
        assert_eq!(
            parse_github_remote_url("ssh://git@github.com:22/g-bastianelli/canopy"),
            Some(("g-bastianelli".to_owned(), "canopy".to_owned()))
        );
        assert_eq!(
            parse_github_remote_url("git://github.com/g-bastianelli/canopy.git"),
            Some(("g-bastianelli".to_owned(), "canopy".to_owned()))
        );
        assert_eq!(
            parse_github_remote_url("https://github.enterprise.com/org/repo.git"),
            None
        );
        assert_eq!(
            parse_github_remote_url("git@ghe.internal:org/repo.git"),
            None
        );
        assert_eq!(
            parse_github_remote_url("https://gitlab.com/org/repo.git"),
            None
        );
        assert_eq!(parse_github_remote_url("/tmp/bare-repo.git"), None);
        assert_eq!(
            parse_github_remote_url("mirrors/git@github.com:org/repo.git"),
            None
        );
        assert_eq!(
            parse_github_remote_url("./git@github.com:org/repo.git"),
            None
        );
        assert_eq!(
            parse_github_remote_url(r"c:\git@github.com:org/repo.git"),
            None
        );
        assert_eq!(
            parse_github_remote_url("https://github.com/only-owner"),
            None
        );
        assert_eq!(
            parse_github_remote_url("https://github.com/owner/repo/extra"),
            None
        );
    }

    #[test]
    fn selects_origin_when_on_github_otherwise_first_github_remote_in_order() {
        let with_github_origin = vec![
            (
                "upstream".to_owned(),
                "https://github.com/upstream/canopy.git".to_owned(),
            ),
            (
                "origin".to_owned(),
                "git@github.com:g-bastianelli/canopy.git".to_owned(),
            ),
        ];
        assert_eq!(
            select_github_remote(&with_github_origin),
            Some(GitHubRemote {
                name: "origin".to_owned(),
                owner: "g-bastianelli".to_owned(),
                repo: "canopy".to_owned(),
            })
        );

        let with_non_github_origin = vec![
            (
                "origin".to_owned(),
                "git@gitlab.com:org/canopy.git".to_owned(),
            ),
            (
                "enterprise".to_owned(),
                "https://github.example.com/org/canopy.git".to_owned(),
            ),
            (
                "github".to_owned(),
                "https://github.com/g-bastianelli/canopy.git".to_owned(),
            ),
            (
                "backup".to_owned(),
                "https://github.com/other/canopy.git".to_owned(),
            ),
        ];
        assert_eq!(
            select_github_remote(&with_non_github_origin),
            Some(GitHubRemote {
                name: "github".to_owned(),
                owner: "g-bastianelli".to_owned(),
                repo: "canopy".to_owned(),
            })
        );

        let no_github = vec![
            (
                "origin".to_owned(),
                "https://github.enterprise.com/org/canopy.git".to_owned(),
            ),
            ("local".to_owned(), "/tmp/remote.git".to_owned()),
        ];
        assert_eq!(select_github_remote(&no_github), None);
    }

    #[test]
    fn resolves_github_remote_from_real_git_config_preferring_origin_then_git_remote_order() {
        let temp = TempDir::new().expect("temp dir");
        let git = real_git_path();
        let runner = runner_with_tools(Some(git), None);

        let fallback_repo = temp.path().join("fallback-repo");
        init_repo(&runner, &fallback_repo);
        runner
            .run_git(
                &fallback_repo,
                GitRunMode::Mutation,
                [
                    "remote",
                    "add",
                    "origin",
                    "https://gitlab.com/org/canopy.git",
                ],
            )
            .expect("add gitlab origin");
        runner
            .run_git(
                &fallback_repo,
                GitRunMode::Mutation,
                [
                    "remote",
                    "add",
                    "alpha",
                    "https://github.com/alpha/canopy.git",
                ],
            )
            .expect("add alpha");
        runner
            .run_git(
                &fallback_repo,
                GitRunMode::Mutation,
                [
                    "remote",
                    "add",
                    "beta",
                    "https://github.com/beta/canopy.git",
                ],
            )
            .expect("add beta");
        assert_eq!(
            resolve_github_remote(&runner, &fallback_repo).expect("resolve fallback"),
            Some(GitHubRemote {
                name: "alpha".to_owned(),
                owner: "alpha".to_owned(),
                repo: "canopy".to_owned(),
            })
        );

        let origin_repo = temp.path().join("origin-repo");
        init_repo(&runner, &origin_repo);
        runner
            .run_git(
                &origin_repo,
                GitRunMode::Mutation,
                ["remote", "add", "aaa", "https://github.com/aaa/canopy.git"],
            )
            .expect("add aaa");
        runner
            .run_git(
                &origin_repo,
                GitRunMode::Mutation,
                [
                    "remote",
                    "add",
                    "origin",
                    "git@github.com:origin/canopy.git",
                ],
            )
            .expect("add github origin");
        assert_eq!(
            resolve_github_remote(&runner, &origin_repo).expect("resolve origin"),
            Some(GitHubRemote {
                name: "origin".to_owned(),
                owner: "origin".to_owned(),
                repo: "canopy".to_owned(),
            })
        );

        let non_utf8_repo = temp.path().join("non-utf8-remote");
        init_repo(&runner, &non_utf8_repo);
        runner
            .run_git(
                &non_utf8_repo,
                GitRunMode::Mutation,
                [
                    OsStr::new("remote"),
                    OsStr::new("add"),
                    OsStr::from_bytes(b"ext-\xff"),
                    OsStr::new("https://github.com/nonutf8/canopy.git"),
                ],
            )
            .expect("add non-utf8 remote");
        assert_eq!(
            resolve_github_remote(&runner, &non_utf8_repo).expect("resolve non-utf8 remote"),
            Some(GitHubRemote {
                name: String::from_utf8_lossy(b"ext-\xff").into_owned(),
                owner: "nonutf8".to_owned(),
                repo: "canopy".to_owned(),
            })
        );
    }

    #[test]
    fn selects_pull_request_per_branch_ignoring_forks_and_prioritizing_open_or_draft() {
        let recorded = br#"{
          "data": {
            "repository": {
              "b0": {
                "nodes": [
                  {
                    "number": 120,
                    "state": "OPEN",
                    "isDraft": false,
                    "headRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    "isCrossRepository": true,
                    "updatedAt": "2026-12-09T12:00:00Z",
                    "url": "https://github.com/g-bastianelli/canopy/pull/120"
                  },
                  {
                    "number": 98,
                    "state": "MERGED",
                    "isDraft": false,
                    "headRefOid": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                    "isCrossRepository": false,
                    "updatedAt": "2026-12-09T11:00:00Z",
                    "url": "https://github.com/g-bastianelli/canopy/pull/98"
                  },
                  {
                    "number": 105,
                    "state": "OPEN",
                    "isDraft": true,
                    "headRefOid": "cccccccccccccccccccccccccccccccccccccccc",
                    "isCrossRepository": false,
                    "updatedAt": "2026-12-08T08:00:00Z",
                    "url": "https://github.com/g-bastianelli/canopy/pull/105"
                  }
                ]
              },
              "b1": {
                "nodes": [
                  {
                    "number": 41,
                    "state": "CLOSED",
                    "isDraft": false,
                    "headRefOid": "1111111111111111111111111111111111111111",
                    "isCrossRepository": false,
                    "updatedAt": "2026-11-01T10:00:00Z",
                    "url": "https://github.com/g-bastianelli/canopy/pull/41"
                  },
                  {
                    "number": 52,
                    "state": "MERGED",
                    "isDraft": false,
                    "headRefOid": "2222222222222222222222222222222222222222",
                    "isCrossRepository": false,
                    "updatedAt": "2026-12-05T10:00:00Z",
                    "url": "https://github.com/g-bastianelli/canopy/pull/52"
                  }
                ]
              },
              "b2": {
                "nodes": [
                  {
                    "number": 70,
                    "state": "OPEN",
                    "isDraft": false,
                    "headRefOid": "3333333333333333333333333333333333333333",
                    "isCrossRepository": true,
                    "updatedAt": "2026-12-09T10:00:00Z",
                    "url": "https://github.com/g-bastianelli/canopy/pull/70"
                  }
                ]
              }
            }
          }
        }"#;

        let branches = vec![
            "renovate/effect".to_owned(),
            "feat/cleanup".to_owned(),
            "fork-only".to_owned(),
        ];
        let parsed = parse_graphql_batch_response(recorded, &branches).expect("parse recorded");

        assert_eq!(
            parsed.get("renovate/effect"),
            Some(&PullRequestSummary {
                number: 105,
                state: PullRequestState::Draft,
                head_ref_oid: "cccccccccccccccccccccccccccccccccccccccc".to_owned(),
                updated_at: "2026-12-08T08:00:00Z".to_owned(),
                url: "https://github.com/g-bastianelli/canopy/pull/105".to_owned(),
            })
        );
        assert_eq!(
            parsed.get("feat/cleanup"),
            Some(&PullRequestSummary {
                number: 52,
                state: PullRequestState::Merged,
                head_ref_oid: "2222222222222222222222222222222222222222".to_owned(),
                updated_at: "2026-12-05T10:00:00Z".to_owned(),
                url: "https://github.com/g-bastianelli/canopy/pull/52".to_owned(),
            })
        );
        assert_eq!(parsed.get("fork-only"), None);
    }

    #[test]
    fn graphql_query_never_embeds_branch_names_and_batches_at_100() {
        let query = build_graphql_batch_query(3);
        assert!(query.contains("$b0: String!"));
        assert!(query.contains("$b2: String!"));
        assert!(query.contains("o0: pullRequests("));
        assert!(query.contains("c0: pullRequests("));
        assert!(query.contains("states: [OPEN]"));
        assert!(query.contains("states: [MERGED, CLOSED]"));
        assert!(!query.contains("feat/"));

        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let git = real_git_path();
        let setup_runner = runner_with_tools(Some(git.clone()), None);
        let head = init_repo(&setup_runner, &repo_dir);
        setup_runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                [
                    "remote",
                    "add",
                    "origin",
                    "https://github.com/notom/canopy.git",
                ],
            )
            .expect("add remote");

        // Create 205 local branches so lookup must split into 100 + 100 + 5 batches.
        for index in 0..204 {
            let name = if index == 0 {
                "feat/quote\"brace{test}".to_owned()
            } else {
                format!("branch-{index:03}")
            };
            setup_runner
                .run_git(&repo_dir, GitRunMode::Mutation, ["branch", &name, &head])
                .expect("create branch");
        }

        let log_file = temp.path().join("gh-batches.log");
        let fake_gh = write_fake_gh(
            temp.path(),
            &format!(
                r#"count=0
query_val=""
for arg in "$@"; do
  case "$arg" in
    query=*) query_val="$arg" ;;
    b[0-9]*=*) count=$((count + 1)) ;;
  esac
done
printf 'batch=%s\n' "$count" >> '{}'
case "$query_val" in
  *"quote"*|*"branch-001"*) echo "branch name leaked into query" >&2; exit 2 ;;
esac
printf '{{"data":{{"repository":{{}}}}}}\n'"#,
                log_file.display()
            ),
        );
        let runner = runner_with_tools(Some(git), Some(fake_gh));
        let result = lookup_pull_requests(&runner, &repo_dir).expect("lookup succeeds");
        assert!(matches!(result, PullRequestLookupResult::Ready { .. }));

        let logged = fs::read_to_string(&log_file).expect("read batch log");
        assert_eq!(logged, "batch=100\nbatch=100\nbatch=5\n");
    }

    fn setup_containment_fixture_repo(
        runner: &ProcessRunner,
        repo_dir: &Path,
        temp_dir: &Path,
    ) -> PathBuf {
        let base = init_repo(runner, repo_dir);

        // 1. merged-exact: tip == headRefOid -> shown + cleanup
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["checkout", "-b", "merged-exact"],
            )
            .expect("checkout merged-exact");
        let merged_exact_tip = commit_file(runner, repo_dir, "a.txt", "1\n", "a1");

        // 2. merged-ancestor: branch tip is ancestor of merged headRefOid -> shown + cleanup
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["checkout", "-b", "merged-ancestor", &base],
            )
            .expect("checkout merged-ancestor");
        let ancestor_tip = commit_file(runner, repo_dir, "b.txt", "1\n", "b1");
        let merged_head_ahead = commit_file(runner, repo_dir, "b.txt", "2\n", "b2");
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["reset", "--hard", &ancestor_tip],
            )
            .expect("reset merged-ancestor to ancestor");

        // 3. staging-ahead: tip has commits beyond merged headRefOid -> hidden (AC-076)
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["checkout", "-b", "staging-ahead", &base],
            )
            .expect("checkout staging-ahead");
        let old_merged_head = commit_file(runner, repo_dir, "c.txt", "1\n", "c1");
        let _staging_tip = commit_file(runner, repo_dir, "c.txt", "2\n", "c2");

        // 4. missing-head: merged headRefOid does not exist locally -> hidden (AC-076)
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["checkout", "-b", "missing-head", &base],
            )
            .expect("checkout missing-head");

        // 5. closed-exact & closed-ahead
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["checkout", "-b", "closed-exact", &base],
            )
            .expect("checkout closed-exact");
        let closed_exact_tip = commit_file(runner, repo_dir, "d.txt", "1\n", "d1");

        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                ["checkout", "-b", "closed-ahead", &base],
            )
            .expect("checkout closed-ahead");
        let closed_head = commit_file(runner, repo_dir, "e.txt", "1\n", "e1");
        let _closed_ahead_tip = commit_file(runner, repo_dir, "e.txt", "2\n", "e2");

        // 6. Remote-only branch on origin pointing at merged_exact_tip -> badge shown, no local cleanup
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                [
                    "update-ref",
                    "refs/remotes/origin/remote-merged",
                    &merged_exact_tip,
                ],
            )
            .expect("create remote ref");
        runner
            .run_git(
                repo_dir,
                GitRunMode::Mutation,
                [
                    "remote",
                    "add",
                    "origin",
                    "https://github.com/notom/canopy.git",
                ],
            )
            .expect("add origin");

        // Alphabetical branch order from BTreeSet:
        // b0=closed-ahead, b1=closed-exact, b2=main, b3=merged-ancestor,
        // b4=merged-exact, b5=missing-head, b6=remote-merged, b7=staging-ahead
        let response_json = serde_json::json!({
            "data": {
                "repository": {
                    "b0": { "nodes": [{ "number": 10, "state": "CLOSED", "isDraft": false, "headRefOid": closed_head, "isCrossRepository": false, "updatedAt": "2026-12-08T10:00:00Z", "url": "https://github.com/notom/canopy/pull/10" }] },
                    "b1": { "nodes": [{ "number": 11, "state": "CLOSED", "isDraft": false, "headRefOid": closed_exact_tip, "isCrossRepository": false, "updatedAt": "2026-12-08T10:00:00Z", "url": "https://github.com/notom/canopy/pull/11" }] },
                    "b2": { "nodes": [{ "number": 12, "state": "OPEN", "isDraft": false, "headRefOid": "9999999999999999999999999999999999999999", "isCrossRepository": false, "updatedAt": "2026-12-09T10:00:00Z", "url": "https://github.com/notom/canopy/pull/12" }] },
                    "b3": { "nodes": [{ "number": 13, "state": "MERGED", "isDraft": false, "headRefOid": merged_head_ahead, "isCrossRepository": false, "updatedAt": "2026-12-08T10:00:00Z", "url": "https://github.com/notom/canopy/pull/13" }] },
                    "b4": { "nodes": [{ "number": 14, "state": "MERGED", "isDraft": false, "headRefOid": merged_exact_tip, "isCrossRepository": false, "updatedAt": "2026-12-08T10:00:00Z", "url": "https://github.com/notom/canopy/pull/14" }] },
                    "b5": { "nodes": [{ "number": 15, "state": "MERGED", "isDraft": false, "headRefOid": "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", "isCrossRepository": false, "updatedAt": "2026-12-08T10:00:00Z", "url": "https://github.com/notom/canopy/pull/15" }] },
                    "b6": { "nodes": [{ "number": 16, "state": "MERGED", "isDraft": false, "headRefOid": merged_exact_tip, "isCrossRepository": false, "updatedAt": "2026-12-08T10:00:00Z", "url": "https://github.com/notom/canopy/pull/16" }] },
                    "b7": { "nodes": [{ "number": 17, "state": "MERGED", "isDraft": false, "headRefOid": old_merged_head, "isCrossRepository": false, "updatedAt": "2026-12-08T10:00:00Z", "url": "https://github.com/notom/canopy/pull/17" }] }
                }
            }
        });
        let response_file = temp_dir.join("response.json");
        fs::write(&response_file, response_json.to_string()).expect("write response");
        write_fake_gh(temp_dir, &format!("cat '{}'", response_file.display()))
    }

    #[test]
    fn evaluates_merged_and_closed_containment_and_missing_head_commit() {
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let git = real_git_path();
        let setup_runner = runner_with_tools(Some(git.clone()), None);
        let fake_gh = setup_containment_fixture_repo(&setup_runner, &repo_dir, temp.path());

        let runner = runner_with_tools(Some(git), Some(fake_gh));
        let result = lookup_pull_requests(&runner, &repo_dir).expect("lookup");

        assert!(matches!(result, PullRequestLookupResult::Ready { .. }));
        if let PullRequestLookupResult::Ready {
            remote_name,
            owner,
            repo,
            by_branch,
            badges_by_ref,
            ..
        } = result
        {
            assert_eq!(remote_name, "origin");
            assert_eq!(owner, "notom");
            assert_eq!(repo, "canopy");
            assert_eq!(by_branch.len(), 8);

            assert_eq!(
                badges_by_ref.get("refs/heads/merged-exact").map(|b| (
                    b.number,
                    b.state,
                    b.can_offer_cleanup
                )),
                Some((14, PullRequestState::Merged, true))
            );
            assert_eq!(
                badges_by_ref.get("refs/heads/merged-ancestor").map(|b| (
                    b.number,
                    b.state,
                    b.can_offer_cleanup
                )),
                Some((13, PullRequestState::Merged, true))
            );
            assert_eq!(
                badges_by_ref.get("refs/heads/main").map(|b| (
                    b.number,
                    b.state,
                    b.can_offer_cleanup
                )),
                Some((12, PullRequestState::Open, false))
            );
            assert_eq!(
                badges_by_ref.get("refs/heads/closed-exact").map(|b| (
                    b.number,
                    b.state,
                    b.can_offer_cleanup
                )),
                Some((11, PullRequestState::Closed, false))
            );
            assert_eq!(
                badges_by_ref
                    .get("refs/remotes/origin/remote-merged")
                    .map(|b| (b.number, b.state, b.can_offer_cleanup)),
                Some((16, PullRequestState::Merged, false))
            );

            assert!(!badges_by_ref.contains_key("refs/heads/staging-ahead"));
            assert!(!badges_by_ref.contains_key("refs/heads/missing-head"));
            assert!(!badges_by_ref.contains_key("refs/heads/closed-ahead"));
        }
    }

    #[test]
    fn classifies_missing_logged_out_failing_gh_and_no_remote() {
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let git = real_git_path();
        let setup_runner = runner_with_tools(Some(git.clone()), None);
        init_repo(&setup_runner, &repo_dir);

        // 1. No GitHub remote -> NoGitHubRemote (even when gh is absent)
        assert_eq!(
            lookup_pull_requests(&setup_runner, &repo_dir).expect("no remote"),
            PullRequestLookupResult::NoGitHubRemote
        );

        setup_runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                [
                    "remote",
                    "add",
                    "origin",
                    "https://github.com/notom/canopy.git",
                ],
            )
            .expect("add remote");

        // 2. Missing gh
        assert!(matches!(
            lookup_pull_requests(&setup_runner, &repo_dir).expect("missing gh"),
            PullRequestLookupResult::Unavailable {
                reason: PullRequestUnavailableReason::GhMissing,
                message,
                fix_command,
                ..
            } if message.contains("restart Canopy") && fix_command.contains("gh auth login")
        ));

        // 3. Logged out via exit code 4
        let logged_out_gh = write_fake_gh(
            temp.path(),
            "echo 'To get started with GitHub CLI, please run: gh auth login' >&2\nexit 4",
        );
        let logged_out_runner = runner_with_tools(Some(git.clone()), Some(logged_out_gh));
        assert!(matches!(
            lookup_pull_requests(&logged_out_runner, &repo_dir).expect("logged out exit 4"),
            PullRequestLookupResult::Unavailable {
                reason: PullRequestUnavailableReason::GhLoggedOut,
                fix_command,
                ..
            } if fix_command == "gh auth login"
        ));

        // 4. Logged out via exit 1 + `gh auth status` empty hosts
        let logged_out_status_gh = write_fake_gh(
            temp.path(),
            r#"if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf '{"hosts":{}}\n'
  exit 0
fi
echo 'authentication required' >&2
exit 1"#,
        );
        let logged_out_status_runner =
            runner_with_tools(Some(git.clone()), Some(logged_out_status_gh));
        assert!(matches!(
            lookup_pull_requests(&logged_out_status_runner, &repo_dir).expect("logged out status"),
            PullRequestLookupResult::Unavailable {
                reason: PullRequestUnavailableReason::GhLoggedOut,
                fix_command,
                ..
            } if fix_command == "gh auth login"
        ));

        // 5. Failing gh while authenticated -> GhFailed
        let failing_gh = write_fake_gh(
            temp.path(),
            r#"if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf '{"hosts":{"github.com":[{"state":"success","active":true}]}}\n'
  exit 0
fi
echo 'HTTP 502 Bad Gateway' >&2
exit 1"#,
        );
        let failing_runner = runner_with_tools(Some(git), Some(failing_gh));
        assert!(matches!(
            lookup_pull_requests(&failing_runner, &repo_dir).expect("gh failed"),
            PullRequestLookupResult::Unavailable {
                reason: PullRequestUnavailableReason::GhFailed,
                details: Some(details),
                ..
            } if details.contains("502 Bad Gateway")
        ));
    }

    #[test]
    fn distinguishes_offline_gh_failure_from_invalid_token_auth_status() {
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let git = real_git_path();
        let setup_runner = runner_with_tools(Some(git.clone()), None);
        init_repo(&setup_runner, &repo_dir);
        setup_runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                [
                    "remote",
                    "add",
                    "origin",
                    "https://github.com/notom/canopy.git",
                ],
            )
            .expect("add remote");

        // Offline/unreachable gh (active account with state: error + dial error) -> GhFailed (not GhLoggedOut)
        let offline_gh = write_fake_gh(
            temp.path(),
            r#"if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf '{"hosts":{"github.com":[{"state":"error","active":true,"error":"Post \"https://api.github.com/graphql\": dial tcp: lookup api.github.com: no such host"}]}}\n'
  exit 1
fi
echo 'error connecting to api.github.com' >&2
exit 1"#,
        );
        let offline_runner = runner_with_tools(Some(git.clone()), Some(offline_gh));
        assert!(matches!(
            lookup_pull_requests(&offline_runner, &repo_dir).expect("offline gh"),
            PullRequestLookupResult::Unavailable {
                reason: PullRequestUnavailableReason::GhFailed,
                ..
            }
        ));

        // Token invalid/revoked in `gh auth status` -> GhLoggedOut
        let invalid_token_gh = write_fake_gh(
            temp.path(),
            r#"if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf '{"hosts":{"github.com":[{"state":"error","active":true,"error":"The token in default is invalid"}]}}\n'
  exit 1
fi
echo 'HTTP 401: Bad credentials' >&2
exit 1"#,
        );
        let invalid_token_runner = runner_with_tools(Some(git), Some(invalid_token_gh));
        assert!(matches!(
            lookup_pull_requests(&invalid_token_runner, &repo_dir).expect("invalid token"),
            PullRequestLookupResult::Unavailable {
                reason: PullRequestUnavailableReason::GhLoggedOut,
                ..
            }
        ));
    }

    fn write_logging_git_wrapper(temp_dir: &Path, real_git: &Path, log_path: &Path) -> PathBuf {
        let wrapped_git = temp_dir.join("git");
        fs::write(
            &wrapped_git,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nexec '{}' \"$@\"\n",
                log_path.display(),
                real_git.display()
            ),
        )
        .expect("write git wrapper");
        let mut perms = fs::metadata(&wrapped_git)
            .expect("stat wrapper")
            .permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&wrapped_git, perms).expect("chmod wrapper");
        wrapped_git
    }

    #[test]
    fn prioritizes_paginated_open_pr_over_newer_merged_prs_and_passes_no_lazy_fetch() {
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let real_git = real_git_path();
        let setup_runner = runner_with_tools(Some(real_git.clone()), None);
        let base = init_repo(&setup_runner, &repo_dir);
        setup_runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                [
                    "remote",
                    "add",
                    "origin",
                    "https://github.com/notom/canopy.git",
                ],
            )
            .expect("add origin");
        setup_runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                ["checkout", "-b", "reused-branch", &base],
            )
            .expect("create reused-branch");
        let merged_head = commit_file(&setup_runner, &repo_dir, "r.txt", "1\n", "r1");
        setup_runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                ["checkout", "-b", "merged-check", &base],
            )
            .expect("create merged-check");
        let merged_check_head = commit_file(&setup_runner, &repo_dir, "m.txt", "1\n", "m1");
        setup_runner
            .run_git(&repo_dir, GitRunMode::Mutation, ["reset", "--hard", &base])
            .expect("reset merged-check to ancestor");

        let git_log = temp.path().join("git-invocations.log");
        let wrapped_git = write_logging_git_wrapper(temp.path(), &real_git, &git_log);

        // Alphabetical BTreeSet order: b0=main, b1=merged-check, b2=reused-branch
        let gh_calls = temp.path().join("gh-calls.log");
        let fake_gh = write_fake_gh(
            temp.path(),
            &format!(
                r#"printf '%s\n' "$*" >> '{}'
case "$*" in
  *"after0="*)
    printf '{{"data":{{"repository":{{"p0":{{"pageInfo":{{"hasNextPage":false,"endCursor":null}},"nodes":[{{"number":999,"state":"OPEN","isDraft":false,"headRefOid":"{base}","isCrossRepository":false,"updatedAt":"2026-12-01T00:00:00Z","url":"https://github.com/notom/canopy/pull/999"}}]}}}}}}}}\n'
    ;;
  *)
    printf '{{"data":{{"repository":{{"o0":{{"pageInfo":{{"hasNextPage":false,"endCursor":null}},"nodes":[]}},"c0":{{"pageInfo":{{"hasNextPage":false,"endCursor":null}},"nodes":[]}},"o1":{{"pageInfo":{{"hasNextPage":false,"endCursor":null}},"nodes":[]}},"c1":{{"pageInfo":{{"hasNextPage":false,"endCursor":null}},"nodes":[{{"number":50,"state":"MERGED","isDraft":false,"headRefOid":"{merged_check_head}","isCrossRepository":false,"updatedAt":"2026-12-05T00:00:00Z","url":"https://github.com/notom/canopy/pull/50"}}]}},"o2":{{"pageInfo":{{"hasNextPage":true,"endCursor":"cursor-open-1"}},"nodes":[{{"number":888,"state":"OPEN","isDraft":false,"headRefOid":"{merged_head}","isCrossRepository":true,"updatedAt":"2026-12-10T00:00:00Z","url":"https://github.com/notom/canopy/pull/888"}}]}},"c2":{{"pageInfo":{{"hasNextPage":false,"endCursor":null}},"nodes":[{{"number":777,"state":"MERGED","isDraft":false,"headRefOid":"{merged_head}","isCrossRepository":false,"updatedAt":"2026-12-10T12:00:00Z","url":"https://github.com/notom/canopy/pull/777"}}]}}}}}}}}\n'
    ;;
esac"#,
                gh_calls.display()
            ),
        );

        let runner = runner_with_tools(Some(wrapped_git), Some(fake_gh));
        let result = lookup_pull_requests(&runner, &repo_dir).expect("lookup");
        assert!(matches!(result, PullRequestLookupResult::Ready { .. }));
        let PullRequestLookupResult::Ready {
            by_branch,
            badges_by_ref,
            ..
        } = result
        else {
            return;
        };
        assert_eq!(
            by_branch.get("reused-branch").map(|p| (p.number, p.state)),
            Some((999, PullRequestState::Open))
        );
        assert_eq!(
            badges_by_ref.get("refs/heads/reused-branch").map(|b| (
                b.number,
                b.state,
                b.can_offer_cleanup
            )),
            Some((999, PullRequestState::Open, false))
        );
        assert_eq!(
            badges_by_ref.get("refs/heads/merged-check").map(|b| (
                b.number,
                b.state,
                b.can_offer_cleanup
            )),
            Some((50, PullRequestState::Merged, true))
        );

        let logged_gh = fs::read_to_string(&gh_calls).expect("read gh log");
        assert!(
            logged_gh.contains("b0=reused-branch") && logged_gh.contains("after0=cursor-open-1")
        );

        let logged_git = fs::read_to_string(&git_log).expect("read git log");
        assert!(logged_git.contains("--no-lazy-fetch cat-file --batch-check=%(objecttype)"));
        assert!(logged_git.contains("--no-lazy-fetch merge-base --is-ancestor"));
    }
}
