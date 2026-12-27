use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::{GitHubRemote, RawGraphQlResponse, run_graphql_request};
use crate::git::history::{GIT_LOG_FORMAT, GraphCommit, is_valid_commit_oid, parse_git_log_z};
use crate::git::runner::{GitRunMode, ProcessRunner};

const GITHUB_AVATAR_PREFIX: &str = "https://avatars.githubusercontent.com/";
const GRAVATAR_PREFIX: &str = "https://gravatar.com/avatar/";
const AVATAR_PIXELS: u32 = 64;
const NOREPLY_DOMAIN: &str = "users.noreply.github.com";
const AUTHORS_PER_GRAPHQL_BATCH: usize = 100;
// shortcut: authors come from the newest 10,000 remote commits and at most 500 of
// them are resolved; raise both if older authors in huge repositories lack avatars.
const MAX_LOGGED_COMMITS: &str = "--max-count=10000";
const MAX_AUTHORS: usize = 500;

/// Avatars resolved per repository during this run, `None` for an account without a
/// usable avatar. Both URL kinds keep serving a changed picture, so later refreshes only
/// look up emails not seen yet.
static RESOLVED: LazyLock<Mutex<HashMap<PathBuf, ResolvedAvatars>>> = LazyLock::new(Mutex::default);

type ResolvedAvatars = BTreeMap<String, Option<String>>;

/// What GitHub answered for one commit of a batch.
#[derive(Debug, PartialEq, Eq)]
enum AvatarMatch {
    GitHub(String),
    /// The commit exists on GitHub but its author email maps to no account.
    NoAccount,
    /// The account's avatar sits outside `avatars.githubusercontent.com`: the CSP blocks it.
    UnusableUrl,
}

#[derive(Deserialize)]
struct RawAvatarCommit {
    author: Option<RawGitActor>,
}

#[derive(Deserialize)]
struct RawGitActor {
    user: Option<RawGitHubUser>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawGitHubUser {
    avatar_url: String,
}

/// Returns each distinct author email with its newest commit, in log order.
fn newest_commit_per_author(commits: Vec<GraphCommit>) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    commits
        .into_iter()
        .filter(|commit| {
            !commit.author_email.is_empty()
                && is_valid_commit_oid(&commit.hash)
                && seen.insert(commit.author_email.clone())
        })
        .map(|commit| (commit.author_email, commit.hash))
        .take(MAX_AUTHORS)
        .collect()
}

/// `12345+login@users.noreply.github.com` carries the GitHub user id, so its
/// avatar needs no API call.
fn noreply_avatar_url(email: &str) -> Option<String> {
    let (local, domain) = email.rsplit_once('@')?;
    if !domain.eq_ignore_ascii_case(NOREPLY_DOMAIN) {
        return None;
    }
    let (id, _login) = local.split_once('+')?;
    if id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(format!(
        "{GITHUB_AVATAR_PREFIX}u/{id}?s={AVATAR_PIXELS}&v=4"
    ))
}

/// `d=404` makes Gravatar answer 404 for unknown emails, so the graph keeps
/// the author initials drawn under the image.
fn gravatar_url(email: &str) -> String {
    let digest = Sha256::digest(email.trim().to_lowercase().as_bytes());
    let mut url = String::from(GRAVATAR_PREFIX);
    for byte in digest {
        let _ = write!(url, "{byte:02x}");
    }
    let _ = write!(url, "?s={AVATAR_PIXELS}&d=404");
    url
}

fn build_avatar_query(batch_len: usize) -> String {
    let mut query = String::from("query($owner: String!, $name: String!");
    for index in 0..batch_len {
        let _ = write!(query, ", $o{index}: GitObjectID!");
    }
    query.push_str(") { repository(owner: $owner, name: $name) { ");
    for index in 0..batch_len {
        let _ = write!(
            query,
            "a{index}: object(oid: $o{index}) {{ ... on Commit {{ author {{ user {{ avatarUrl(size: {AVATAR_PIXELS}) }} }} }} }} "
        );
    }
    query.push_str("} }");
    query
}

/// GitHub's answer per batch index. A commit GitHub does not have is left out, and the
/// whole response is `None` when it carries any GraphQL error: GitHub did not answer
/// for those authors.
fn parse_avatar_response(bytes: &[u8]) -> Option<BTreeMap<usize, AvatarMatch>> {
    let parsed = serde_json::from_slice::<RawGraphQlResponse<RawAvatarCommit>>(bytes).ok()?;
    if !parsed.errors.is_empty() {
        return None;
    }
    Some(
        parsed
            .data?
            .repository?
            .into_iter()
            .filter_map(|(alias, commit)| {
                let index = alias.strip_prefix('a')?.parse().ok()?;
                let answer = match commit?.author?.user {
                    None => AvatarMatch::NoAccount,
                    Some(user) if user.avatar_url.starts_with(GITHUB_AVATAR_PREFIX) => {
                        AvatarMatch::GitHub(user.avatar_url)
                    }
                    Some(_) => AvatarMatch::UnusableUrl,
                };
                Some((index, answer))
            })
            .collect(),
    )
}

/// GitHub's avatar for each author it matched and Gravatar for each one it checked
/// without a match. Gravatar never sees an email GitHub did not answer for.
fn resolve_batch(batch: &[(String, String)], response: &[u8]) -> Vec<(String, Option<String>)> {
    let Some(found) = parse_avatar_response(response) else {
        return Vec::new();
    };
    batch
        .iter()
        .enumerate()
        .filter_map(|(index, (email, _))| {
            let url = match found.get(&index)? {
                AvatarMatch::GitHub(url) => Some(url.clone()),
                AvatarMatch::NoAccount => Some(gravatar_url(email)),
                AvatarMatch::UnusableUrl => None,
            };
            Some((email.clone(), url))
        })
        .collect()
}

/// Resolves author avatars for the graph: GitHub noreply ids first, then the
/// GitHub account linked to each author's newest pushed commit, then Gravatar.
/// Best effort: a failed `git` or `gh` call only means fewer avatars, retried next refresh.
pub(crate) fn lookup_author_avatars(
    runner: &ProcessRunner,
    repo_path: &Path,
    remote: &GitHubRemote,
) -> BTreeMap<String, String> {
    let mut avatars = RESOLVED
        .lock()
        .ok()
        .and_then(|resolved| resolved.get(repo_path).cloned())
        .unwrap_or_default();
    // Same format and encoding as the graph history, so emails match `GraphCommit` exactly.
    let remotes_arg = format!("--remotes={}", remote.name);
    let Ok(commits) = runner
        .run_git(
            repo_path,
            GitRunMode::Read,
            [
                "log",
                "-z",
                "--no-show-signature",
                "--encoding=UTF-8",
                MAX_LOGGED_COMMITS,
                GIT_LOG_FORMAT,
                remotes_arg.as_str(),
                "--",
            ],
        )
        .and_then(|log| parse_git_log_z(&log.stdout))
    else {
        return usable(avatars);
    };

    let mut unresolved = Vec::new();
    for (email, oid) in newest_commit_per_author(commits) {
        if avatars.contains_key(&email) {
            continue;
        }
        if let Some(url) = noreply_avatar_url(&email) {
            avatars.insert(email, Some(url));
        } else {
            unresolved.push((email, oid));
        }
    }

    for batch in unresolved.chunks(AUTHORS_PER_GRAPHQL_BATCH) {
        let query = build_avatar_query(batch.len());
        let vars = batch
            .iter()
            .enumerate()
            .map(|(index, (_, oid))| (format!("o{index}"), oid.clone()));
        let Ok(stdout) = run_graphql_request(runner, repo_path, remote, &query, vars) else {
            break;
        };
        avatars.extend(resolve_batch(batch, &stdout));
    }

    if let Ok(mut resolved) = RESOLVED.lock() {
        resolved.insert(repo_path.to_path_buf(), avatars.clone());
    }
    usable(avatars)
}

fn usable(avatars: ResolvedAvatars) -> BTreeMap<String, String> {
    avatars
        .into_iter()
        .filter_map(|(email, url)| Some((email, url?)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const OID_A: &str = "1111111111111111111111111111111111111111";
    const OID_B: &str = "2222222222222222222222222222222222222222";

    fn commit(hash: &str, email: &str) -> GraphCommit {
        GraphCommit {
            hash: hash.to_owned(),
            parents: Vec::new(),
            author_name: "Ada".to_owned(),
            author_email: email.to_owned(),
            author_timestamp: 0,
            subject: String::new(),
        }
    }

    #[test]
    fn newest_commit_per_author_keeps_the_first_commit_per_email() {
        let commits = vec![
            commit(OID_A, "ada@example.com"),
            commit(OID_B, "ada@example.com"),
            commit(OID_B, "grace@example.com"),
        ];
        assert_eq!(
            newest_commit_per_author(commits),
            vec![
                ("ada@example.com".to_owned(), OID_A.to_owned()),
                ("grace@example.com".to_owned(), OID_B.to_owned()),
            ]
        );
    }

    #[test]
    fn newest_commit_per_author_skips_empty_emails_and_invalid_oids() {
        let commits = vec![commit(OID_A, ""), commit("not-an-oid", "ada@example.com")];
        assert_eq!(newest_commit_per_author(commits), Vec::new());
    }

    #[test]
    fn noreply_avatar_url_reads_the_user_id() {
        assert_eq!(
            noreply_avatar_url("15146913+g-bastianelli@users.noreply.github.com").as_deref(),
            Some("https://avatars.githubusercontent.com/u/15146913?s=64&v=4")
        );
        assert_eq!(
            noreply_avatar_url("42+ada@Users.NoReply.GitHub.com").as_deref(),
            Some("https://avatars.githubusercontent.com/u/42?s=64&v=4")
        );
    }

    #[test]
    fn noreply_avatar_url_rejects_other_emails() {
        assert_eq!(noreply_avatar_url("ada@users.noreply.github.com"), None);
        assert_eq!(noreply_avatar_url("x+ada@users.noreply.github.com"), None);
        assert_eq!(noreply_avatar_url("42+ada@example.com"), None);
        assert_eq!(noreply_avatar_url("é"), None);
    }

    #[test]
    fn gravatar_url_hashes_the_normalized_email_with_sha256() {
        // Example hash from the Gravatar documentation for "MyEmailAddress@example.com ".
        assert_eq!(
            gravatar_url(" MyEmailAddress@example.com "),
            "https://gravatar.com/avatar/84059b07d4be67b806386c0aad8070a23f18836bbaae342275dc0a83414c32ee?s=64&d=404"
        );
    }

    #[test]
    fn build_avatar_query_declares_one_variable_and_alias_per_commit() {
        let query = build_avatar_query(2);
        assert!(query.starts_with(
            "query($owner: String!, $name: String!, $o0: GitObjectID!, $o1: GitObjectID!)"
        ));
        assert!(query.contains("a0: object(oid: $o0)"));
        assert!(query.contains("a1: object(oid: $o1)"));
        assert!(query.contains("avatarUrl(size: 64)"));
    }

    #[test]
    fn parse_avatar_response_keeps_only_github_avatar_urls() {
        let body = br#"{"data":{"repository":{
            "a0":{"author":{"user":{"avatarUrl":"https://avatars.githubusercontent.com/u/1?s=64&v=4"}}},
            "a1":null,
            "a2":{"author":{"user":null}},
            "a3":{"author":{"user":{"avatarUrl":"https://evil.example/a.png"}}},
            "a4":{}
        }}}"#;
        assert_eq!(
            parse_avatar_response(body),
            Some(BTreeMap::from([
                (
                    0,
                    AvatarMatch::GitHub(
                        "https://avatars.githubusercontent.com/u/1?s=64&v=4".to_owned()
                    )
                ),
                (2, AvatarMatch::NoAccount),
                (3, AvatarMatch::UnusableUrl),
            ]))
        );
    }

    #[test]
    fn parse_avatar_response_treats_partial_errors_as_unanswered() {
        let body = br#"{"data":{"repository":{
            "a0":{"author":{"user":{"avatarUrl":"https://avatars.githubusercontent.com/u/1?s=64&v=4"}}},
            "a1":null
        }},"errors":[{"message":"timeout","path":["repository","a1"]}]}"#;
        assert_eq!(parse_avatar_response(body), None);
    }

    #[test]
    fn parse_avatar_response_rejects_bodies_without_repository_data() {
        assert_eq!(parse_avatar_response(b"not json"), None);
        assert_eq!(parse_avatar_response(br#"{"data":null}"#), None);
        assert_eq!(
            parse_avatar_response(br#"{"errors":[{"message":"API rate limit exceeded"}]}"#),
            None
        );
    }

    #[test]
    fn resolve_batch_falls_back_to_gravatar_only_for_authors_github_checked() {
        let batch = vec![
            ("ada@example.com".to_owned(), OID_A.to_owned()),
            ("grace@example.com".to_owned(), OID_B.to_owned()),
            ("eve@example.com".to_owned(), OID_B.to_owned()),
            ("mallory@example.com".to_owned(), OID_B.to_owned()),
        ];
        let answered = br#"{"data":{"repository":{
            "a0":{"author":{"user":{"avatarUrl":"https://avatars.githubusercontent.com/u/1?s=64&v=4"}}},
            "a1":{"author":{"user":null}},
            "a2":{"author":{"user":{"avatarUrl":"https://private-avatars.githubusercontent.com/u/2"}}},
            "a3":null
        }}}"#;
        assert_eq!(
            resolve_batch(&batch, answered),
            vec![
                (
                    "ada@example.com".to_owned(),
                    Some("https://avatars.githubusercontent.com/u/1?s=64&v=4".to_owned())
                ),
                (
                    "grace@example.com".to_owned(),
                    Some(gravatar_url("grace@example.com"))
                ),
                ("eve@example.com".to_owned(), None),
            ]
        );
        assert_eq!(
            resolve_batch(
                &batch,
                br#"{"errors":[{"message":"API rate limit exceeded"}]}"#
            ),
            Vec::new()
        );
    }
}
