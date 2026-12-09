use std::ffi::OsString;
use std::fmt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Machine-detectable failure classification returned to the UI without
/// parsing localized git error messages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind")]
pub enum FailureClass {
    #[serde(rename_all = "camelCase")]
    IndexLocked {
        lock_path: String,
    },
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
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "used by run_git when git commands fail in slice 1+"
        )
    )]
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

    pub(crate) fn executable_not_found(binary: &str) -> Self {
        let message = format!(
            "Could not find `{binary}` executable in the login shell PATH or inherited PATH."
        );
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
        let text = arg.to_string_lossy();
        parts.push(shell_quote(&text));
    }
    parts.join(" ")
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
        let args = vec![
            OsString::from("commit"),
            OsString::from("-m"),
            OsString::from("hello 'world' $HOME"),
            OsString::from(""),
            OsString::from("--path=a/b"),
        ];
        assert_eq!(
            format_command_line("git", &args),
            "git commit -m 'hello '\"'\"'world'\"'\"' $HOME' '' --path=a/b"
        );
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
}
