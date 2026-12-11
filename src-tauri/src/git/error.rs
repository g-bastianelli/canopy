use std::ffi::OsString;
use std::fmt;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::shell_env::PathSource;

/// Details of a divergent pull detected before running `git pull` (D8).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DivergentPullInfo {
    pub branch: String,
    pub branch_identity: String,
    pub upstream: String,
    pub upstream_identity: String,
    pub ahead: u32,
    pub behind: u32,
}

/// Details of a rejected branch update push after fetching the remote (D8, AC-045, AC-084).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PushRejectedInfo {
    pub branch: String,
    pub branch_identity: String,
    pub expected_local_oid: String,
    pub remote: String,
    pub remote_identity: String,
    pub expected_push_endpoint_identity: String,
    pub upstream: String,
    pub upstream_identity: Option<String>,
    pub dst_ref_identity: String,
    pub expected_remote_oid: String,
    pub ahead: u32,
    pub behind: u32,
    pub can_pull: bool,
    pub can_force_with_lease: bool,
    pub set_upstream: bool,
}

/// Machine-detectable failure classification returned to the UI without
/// parsing localized git error messages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind")]
pub enum FailureClass {
    #[serde(rename_all = "camelCase")]
    IndexLocked {
        lock_path: String,
    },
    CheckoutBlockedByLocalChanges,
    DivergentPullWithoutStrategy(#[ts(inline)] Box<DivergentPullInfo>),
    PushRejected(#[ts(inline)] Box<PushRejectedInfo>),
    Other,
}

/// Typed, serializable error returned by backend commands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub message: String,
    pub output: String,
    pub command: Option<String>,
    pub exit_code: Option<i32>,
    pub failure_class: FailureClass,
}

impl CommandError {
    pub(crate) fn from_git_failure(
        command: String,
        exit_code: Option<i32>,
        stdout: &[u8],
        stderr: &[u8],
        failure_class: FailureClass,
    ) -> Self {
        let output = combine_output(stdout, stderr);
        let message = match &failure_class {
            FailureClass::IndexLocked { lock_path } => {
                format!("Another git process is running (lock file: {lock_path}).")
            }
            FailureClass::CheckoutBlockedByLocalChanges => {
                if output.is_empty() {
                    format!("Checkout blocked by uncommitted changes: {command}")
                } else {
                    output.clone()
                }
            }
            FailureClass::DivergentPullWithoutStrategy(info) => {
                format!(
                    "Branch `{}` and upstream `{}` have diverged ({} local, {} upstream) and no pull strategy is configured.",
                    info.branch, info.upstream, info.ahead, info.behind
                )
            }
            FailureClass::PushRejected(info) => {
                format!(
                    "Push of `{}` to `{}` (`{}`) was rejected ({} local, {} remote).",
                    info.branch, info.remote, info.upstream, info.ahead, info.behind
                )
            }
            FailureClass::Other => {
                if output.is_empty() {
                    format!("Git command failed: {command}")
                } else {
                    output.clone()
                }
            }
        };
        Self {
            message,
            output,
            command: Some(command),
            exit_code,
            failure_class,
        }
    }

    pub(crate) fn from_process_failure(
        binary: &str,
        command: String,
        exit_code: Option<i32>,
        stdout: &[u8],
        stderr: &[u8],
    ) -> Self {
        let output = combine_output(stdout, stderr);
        let message = if output.is_empty() {
            format!("Command `{binary}` failed: {command}")
        } else {
            output.clone()
        };
        Self {
            message,
            output,
            command: Some(command),
            exit_code,
            failure_class: FailureClass::Other,
        }
    }

    pub(crate) fn executable_not_found(binary: &str, path_source: PathSource) -> Self {
        let message = match path_source {
            PathSource::LoginShell => {
                format!("Could not find `{binary}` executable in the login shell PATH.")
            }
            PathSource::InheritedFallback => format!(
                "Could not find `{binary}` executable in the inherited PATH (login shell PATH was unavailable)."
            ),
        };
        Self {
            message: message.clone(),
            output: message,
            command: None,
            exit_code: None,
            failure_class: FailureClass::Other,
        }
    }

    pub(crate) fn spawn_failed(command: String, error: &std::io::Error) -> Self {
        let message = format!("Failed to start `{command}`: {error}");
        Self {
            message: message.clone(),
            output: message,
            command: Some(command),
            exit_code: None,
            failure_class: FailureClass::Other,
        }
    }

    pub(crate) fn not_a_repository(path: &Path, output: String, command: Option<String>) -> Self {
        let display_path = path.display();
        let message = format!("`{display_path}` is not inside a git working copy.");
        Self {
            message,
            output,
            command,
            exit_code: None,
            failure_class: FailureClass::Other,
        }
    }

    pub(crate) fn repository_not_found(repository_id: &str) -> Self {
        let message = format!("Repository session `{repository_id}` is not open.");
        Self {
            message: message.clone(),
            output: String::new(),
            command: None,
            exit_code: None,
            failure_class: FailureClass::Other,
        }
    }

    pub(crate) fn divergent_pull_without_strategy(
        branch: String,
        branch_identity: String,
        upstream: String,
        upstream_identity: String,
        ahead: u32,
        behind: u32,
        command: String,
    ) -> Self {
        let message = format!(
            "Branch `{branch}` and upstream `{upstream}` have diverged ({ahead} local, {behind} upstream) and no pull strategy is configured."
        );
        Self {
            message,
            output: String::new(),
            command: Some(command),
            exit_code: None,
            failure_class: FailureClass::DivergentPullWithoutStrategy(Box::new(
                DivergentPullInfo {
                    branch,
                    branch_identity,
                    upstream,
                    upstream_identity,
                    ahead,
                    behind,
                },
            )),
        }
    }

    pub(crate) fn push_rejected(
        info: PushRejectedInfo,
        command: String,
        exit_code: Option<i32>,
        stdout: &[u8],
        stderr: &[u8],
    ) -> Self {
        Self::from_git_failure(
            command,
            exit_code,
            stdout,
            stderr,
            FailureClass::PushRejected(Box::new(info)),
        )
    }

    pub(crate) fn internal(message: impl Into<String>) -> Self {
        let message = message.into();
        Self {
            message: message.clone(),
            output: message,
            command: None,
            exit_code: None,
            failure_class: FailureClass::Other,
        }
    }
}

impl fmt::Display for CommandError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CommandError {}

pub(crate) fn combine_output(stdout: &[u8], stderr: &[u8]) -> String {
    let out = String::from_utf8_lossy(stdout).trim_end().to_owned();
    let err = String::from_utf8_lossy(stderr).trim_end().to_owned();
    match (out.is_empty(), err.is_empty()) {
        (true, true) => String::new(),
        (true, false) => err,
        (false, true) => out,
        (false, false) => format!("{out}\n{err}"),
    }
}

/// Formats an executable and its raw argument array as an equivalent shell-safe
/// command line for display and error reporting. Never executed by a shell.
pub(crate) fn format_command_line(program: &str, args: &[OsString]) -> String {
    let mut parts = Vec::with_capacity(1 + args.len());
    parts.push(shell_quote(program));
    for arg in args {
        if let Some(text) = arg.to_str() {
            parts.push(shell_quote(text));
        } else {
            parts.push(shell_quote_bytes(arg.as_bytes()));
        }
    }
    parts.join(" ")
}

fn shell_quote_bytes(bytes: &[u8]) -> String {
    use std::fmt::Write as _;

    let mut quoted = String::with_capacity(bytes.len() + 3);
    quoted.push_str("$'");
    for chunk in bytes.utf8_chunks() {
        for ch in chunk.valid().chars() {
            match ch {
                '\'' => quoted.push_str("\\'"),
                '\\' => quoted.push_str("\\\\"),
                '\n' => quoted.push_str("\\n"),
                '\r' => quoted.push_str("\\r"),
                '\t' => quoted.push_str("\\t"),
                c if c.is_ascii_control() => {
                    let _ = write!(quoted, "\\{:03o}", c as u8);
                }
                c => quoted.push(c),
            }
        }
        for &byte in chunk.invalid() {
            let _ = write!(quoted, "\\{byte:03o}");
        }
    }
    quoted.push('\'');
    quoted
}

fn shell_quote(token: &str) -> String {
    if !token.is_empty()
        && token.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'/' | b':' | b'=')
        })
    {
        return token.to_owned();
    }

    let mut quoted = String::with_capacity(token.len() + 2);
    quoted.push('\'');
    for ch in token.chars() {
        if ch == '\'' {
            quoted.push_str("'\"'\"'");
        } else {
            quoted.push(ch);
        }
    }
    quoted.push('\'');
    quoted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combines_stdout_and_stderr_cleanly() {
        assert_eq!(combine_output(b"", b""), "");
        assert_eq!(combine_output(b"", b"fatal: bad\n\n"), "fatal: bad");
        assert_eq!(combine_output(b"out\n", b""), "out");
        assert_eq!(combine_output(b"out\n", b"err\n"), "out\nerr");
    }

    #[test]
    fn formats_equivalent_command_line_with_unusual_arguments() {
        use std::os::unix::ffi::OsStringExt;

        let args = vec![
            OsString::from("commit"),
            OsString::from("-m"),
            OsString::from("hello 'world' $HOME"),
            OsString::from(""),
            OsString::from("--path=a/b"),
            OsString::from_vec(b"dir/bad\xffa.txt".to_vec()),
        ];
        let formatted = format_command_line("git", &args);
        assert_eq!(
            formatted,
            "git commit -m 'hello '\"'\"'world'\"'\"' $HOME' '' --path=a/b $'dir/bad\\377a.txt'"
        );
        assert!(!formatted.contains('\u{FFFD}'));
    }

    #[test]
    fn executable_not_found_names_the_selected_path_source() {
        let login_err = CommandError::executable_not_found("git", PathSource::LoginShell);
        assert!(login_err.message.contains("login shell PATH"));
        assert!(!login_err.message.contains("inherited PATH"));

        let fallback_err = CommandError::executable_not_found("git", PathSource::InheritedFallback);
        assert!(fallback_err.message.contains("inherited PATH"));
    }

    #[test]
    fn serializes_command_error_matching_typescript_contract() {
        let error = CommandError::from_git_failure(
            "git add foo".to_owned(),
            Some(128),
            b"",
            b"fatal: Unable to create index.lock\n",
            FailureClass::IndexLocked {
                lock_path: "/tmp/repo/.git/index.lock".to_owned(),
            },
        );
        let value = serde_json::to_value(&error).expect("serialize CommandError");
        assert_eq!(
            value,
            serde_json::json!({
                "message": "Another git process is running (lock file: /tmp/repo/.git/index.lock).",
                "output": "fatal: Unable to create index.lock",
                "command": "git add foo",
                "exitCode": 128,
                "failureClass": {
                    "kind": "IndexLocked",
                    "lockPath": "/tmp/repo/.git/index.lock",
                }
            })
        );
    }

    #[test]
    fn serializes_checkout_blocked_failure_class() {
        let error = CommandError::from_git_failure(
            "git switch --no-guess topic".to_owned(),
            Some(1),
            b"",
            b"error: Your local changes to the following files would be overwritten by checkout:\n\tfile.txt\n",
            FailureClass::CheckoutBlockedByLocalChanges,
        );
        let value = serde_json::to_value(&error).expect("serialize CommandError");
        assert_eq!(
            value["failureClass"],
            serde_json::json!({ "kind": "CheckoutBlockedByLocalChanges" })
        );
        assert!(
            value["message"]
                .as_str()
                .is_some_and(|m| m.contains("file.txt"))
        );
    }

    #[test]
    fn serializes_divergent_pull_without_strategy_failure_class() {
        let error = CommandError::divergent_pull_without_strategy(
            "main".to_owned(),
            "6d61696e".to_owned(),
            "origin/main".to_owned(),
            "6f726967696e:726566732f68656164732f6d61696e".to_owned(),
            2,
            3,
            "git pull".to_owned(),
        );
        let value = serde_json::to_value(&error).expect("serialize CommandError");
        assert_eq!(
            value,
            serde_json::json!({
                "message": "Branch `main` and upstream `origin/main` have diverged (2 local, 3 upstream) and no pull strategy is configured.",
                "output": "",
                "command": "git pull",
                "exitCode": null,
                "failureClass": {
                    "kind": "DivergentPullWithoutStrategy",
                    "branch": "main",
                    "branchIdentity": "6d61696e",
                    "upstream": "origin/main",
                    "upstreamIdentity": "6f726967696e:726566732f68656164732f6d61696e",
                    "ahead": 2,
                    "behind": 3,
                }
            })
        );
    }

    #[test]
    fn serializes_push_rejected_failure_class() {
        let error = CommandError::push_rejected(
            PushRejectedInfo {
                branch: "main".to_owned(),
                branch_identity: "6d61696e".to_owned(),
                expected_local_oid: "0000000000000000000000000000000000000000".to_owned(),
                remote: "origin".to_owned(),
                remote_identity: "6f726967696e".to_owned(),
                expected_push_endpoint_identity: "2f746d702f6f726967696e2e676974".to_owned(),
                upstream: "origin/main".to_owned(),
                upstream_identity: Some("6f726967696e:726566732f68656164732f6d61696e".to_owned()),
                dst_ref_identity: "726566732f68656164732f6d61696e".to_owned(),
                expected_remote_oid: "1111111111111111111111111111111111111111".to_owned(),
                ahead: 1,
                behind: 2,
                can_pull: true,
                can_force_with_lease: true,
                set_upstream: false,
            },
            "git push -- origin refs/heads/main:refs/heads/main".to_owned(),
            Some(1),
            b"!\trefs/heads/main:refs/heads/main\t[rejected] (non-fast-forward)\n",
            b"",
        );
        let value = serde_json::to_value(&error).expect("serialize CommandError");
        assert_eq!(
            value,
            serde_json::json!({
                "message": "Push of `main` to `origin` (`origin/main`) was rejected (1 local, 2 remote).",
                "output": "!\trefs/heads/main:refs/heads/main\t[rejected] (non-fast-forward)",
                "command": "git push -- origin refs/heads/main:refs/heads/main",
                "exitCode": 1,
                "failureClass": {
                    "kind": "PushRejected",
                    "branch": "main",
                    "branchIdentity": "6d61696e",
                    "expectedLocalOid": "0000000000000000000000000000000000000000",
                    "remote": "origin",
                    "remoteIdentity": "6f726967696e",
                    "expectedPushEndpointIdentity": "2f746d702f6f726967696e2e676974",
                    "upstream": "origin/main",
                    "upstreamIdentity": "6f726967696e:726566732f68656164732f6d61696e",
                    "dstRefIdentity": "726566732f68656164732f6d61696e",
                    "expectedRemoteOid": "1111111111111111111111111111111111111111",
                    "ahead": 1,
                    "behind": 2,
                    "canPull": true,
                    "canForceWithLease": true,
                    "setUpstream": false,
                }
            })
        );
    }
}
