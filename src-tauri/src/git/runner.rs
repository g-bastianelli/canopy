use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

use rustix::fs::{OFlags, fcntl_getfl, fcntl_setfl};
use rustix::process::{Pid, Signal, kill_process_group, test_kill_process_group};

use crate::git::error::{CommandError, FailureClass, format_command_line};
use crate::shell_env::{ExecutableKind, ShellEnv};

const CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(10);
const CANCEL_KILL_GRACE: Duration = Duration::from_millis(500);
const POST_SIGKILL_WAIT_CAP: Duration = Duration::from_millis(500);
const POST_EXIT_DRAIN_CAP: Duration = Duration::from_millis(50);
const MAX_CHUNKS_PER_POLL: usize = 8;

#[derive(Default, Debug)]
struct CancelState {
    cancelled: bool,
    active_pgid: Option<i32>,
}

/// Thread-safe cancellation handle for an in-flight cancellable git process.
/// Sends `SIGTERM` to the child's isolated process group when cancelled.
#[derive(Default, Debug)]
pub(crate) struct ProcessCancelToken {
    state: Mutex<CancelState>,
    cv: Condvar,
}

impl ProcessCancelToken {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .cancelled
    }

    /// Marks the token cancelled, wakes any polling waiter, and immediately
    /// sends `SIGTERM` to the active child process group (if any) while the
    /// state lock prevents concurrent reaping.
    pub(crate) fn cancel(&self) {
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        guard.cancelled = true;
        if let Some(raw_pgid) = guard.active_pgid
            && let Some(pid) = Pid::from_raw(raw_pgid)
        {
            let _ = kill_process_group(pid, Signal::TERM);
        }
        self.cv.notify_all();
    }
}

/// Outcome of running a cancellable git command.
#[derive(Debug)]
pub(crate) enum CancellableGitOutcome {
    Completed(Result<ProcessOutput, CommandError>),
    Cancelled,
}

/// Distinguishes read-only git commands (which disable optional locks) from
/// mutating commands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GitRunMode {
    Read,
    Mutation,
}

/// Captured result of running an external CLI process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProcessOutput {
    pub(crate) stdout: Vec<u8>,
    pub(crate) stderr: Vec<u8>,
    pub(crate) exit_code: Option<i32>,
    pub(crate) success: bool,
    pub(crate) command: String,
}

/// Captured stdout of a git command bounded to a maximum byte budget.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CappedProcessOutput {
    pub(crate) stdout: Vec<u8>,
    pub(crate) truncated: bool,
}

/// Runs `git`, `gh` and `paradev` non-interactively using argument arrays and
/// the executables resolved at startup.
#[derive(Debug, Clone)]
pub(crate) struct ProcessRunner {
    shell_env: Arc<ShellEnv>,
}

impl ProcessRunner {
    pub(crate) const fn new(shell_env: Arc<ShellEnv>) -> Self {
        Self { shell_env }
    }

    pub(crate) fn shell_env(&self) -> &ShellEnv {
        &self.shell_env
    }

    /// Runs `git` with an argument array in `cwd`. On a non-zero exit, detects
    /// whether `index.lock` is held and returns a typed `CommandError`.
    pub(crate) fn run_git<I, S>(
        &self,
        cwd: &Path,
        mode: GitRunMode,
        args: I,
    ) -> Result<ProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let output = self.run_git_output(cwd, mode, args)?;
        if output.success {
            return Ok(output);
        }

        let failure_class = self
            .detect_index_lock(cwd)
            .map_or(FailureClass::Other, |lock_path| FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            });

        Err(CommandError::from_git_failure(
            output.command,
            output.exit_code,
            &output.stdout,
            &output.stderr,
            failure_class,
        ))
    }

    /// Runs `git` with an argument array in `cwd` using a dedicated process
    /// group so `cancel` can terminate it immediately via `SIGTERM` (and
    /// escalate to `SIGKILL` if it does not exit within 500ms).
    pub(crate) fn run_git_cancellable<I, S>(
        &self,
        cwd: &Path,
        mode: GitRunMode,
        args: I,
        cancel: &Arc<ProcessCancelToken>,
    ) -> CancellableGitOutcome
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        if cancel.is_cancelled() {
            return CancellableGitOutcome::Cancelled;
        }

        let args_vec = collect_args(args);
        let (executable, display_command) = match self.prepare_git_invocation(&args_vec) {
            Ok(prepared) => prepared,
            Err(error) => return CancellableGitOutcome::Completed(Err(error)),
        };

        let mut command = self.build_git_command(executable, cwd, mode, &args_vec);
        command.process_group(0);

        let output = match spawn_git_output_cancellable(&mut command, display_command, cancel) {
            Ok(Some(output)) => output,
            Ok(None) => return CancellableGitOutcome::Cancelled,
            Err(error) => return CancellableGitOutcome::Completed(Err(error)),
        };

        if output.success {
            return CancellableGitOutcome::Completed(Ok(output));
        }

        let failure_class = self
            .detect_index_lock(cwd)
            .map_or(FailureClass::Other, |lock_path| FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            });

        CancellableGitOutcome::Completed(Err(CommandError::from_git_failure(
            output.command,
            output.exit_code,
            &output.stdout,
            &output.stderr,
            failure_class,
        )))
    }

    /// Runs `git` and captures at most `max_bytes` of `stdout`, stopping the
    /// process early once the budget is exceeded.
    pub(crate) fn run_git_stdout_capped<I, S>(
        &self,
        cwd: &Path,
        mode: GitRunMode,
        args: I,
        max_bytes: usize,
    ) -> Result<CappedProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let args_vec = collect_args(args);
        let (executable, display_command) = self.prepare_git_invocation(&args_vec)?;
        let mut command = self.build_git_command(executable, cwd, mode, &args_vec);
        let output = spawn_git_output_capped(&mut command, display_command, max_bytes)?;
        if output.success || output.truncated {
            return Ok(CappedProcessOutput {
                stdout: output.stdout,
                truncated: output.truncated,
            });
        }

        let failure_class = self
            .detect_index_lock(cwd)
            .map_or(FailureClass::Other, |lock_path| FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            });

        Err(CommandError::from_git_failure(
            output.command,
            output.exit_code,
            &output.stdout,
            &output.stderr,
            failure_class,
        ))
    }

    /// Runs `git` and returns its raw `ProcessOutput` even on non-zero exits,
    /// spawning the executable once with no retries.
    pub(crate) fn run_git_output<I, S>(
        &self,
        cwd: &Path,
        mode: GitRunMode,
        args: I,
    ) -> Result<ProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.run_git_output_with_env(cwd, mode, args, std::iter::empty::<(&str, &OsStr)>())
    }

    /// Runs `git` with additional environment variable overrides (such as
    /// `GIT_SEQUENCE_EDITOR` and `GIT_EDITOR` per D8) and returns its raw
    /// `ProcessOutput` even on non-zero exits, spawning once with no retries.
    pub(crate) fn run_git_output_with_env<I, S, E, K, V>(
        &self,
        cwd: &Path,
        mode: GitRunMode,
        args: I,
        extra_env: E,
    ) -> Result<ProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
        E: IntoIterator<Item = (K, V)>,
        K: AsRef<OsStr>,
        V: AsRef<OsStr>,
    {
        let args_vec = collect_args(args);
        let (executable, display_command) = self.prepare_git_invocation(&args_vec)?;
        let mut command = self.build_git_command(executable, cwd, mode, &args_vec);
        for (key, value) in extra_env {
            command.env(key, value);
        }
        spawn_git_output(&mut command, display_command)
    }

    /// Runs `git` with `stdin_bytes` piped to standard input and returns its
    /// raw `ProcessOutput` even on non-zero exits, spawning once with no retries.
    pub(crate) fn run_git_output_with_stdin<I, S>(
        &self,
        cwd: &Path,
        mode: GitRunMode,
        args: I,
        stdin_bytes: &[u8],
    ) -> Result<ProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let args_vec = collect_args(args);
        let (executable, display_command) = self.prepare_git_invocation(&args_vec)?;
        let mut command = self.build_git_command(executable, cwd, mode, &args_vec);
        spawn_git_output_with_stdin(&mut command, display_command, stdin_bytes)
    }

    /// Runs `git` with `stdin_bytes` piped to standard input. On a non-zero
    /// exit, detects whether `index.lock` is held and returns a typed
    /// `CommandError` without deleting the lock file.
    pub(crate) fn run_git_with_stdin<I, S>(
        &self,
        cwd: &Path,
        mode: GitRunMode,
        args: I,
        stdin_bytes: &[u8],
    ) -> Result<ProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let output = self.run_git_output_with_stdin(cwd, mode, args, stdin_bytes)?;
        if output.success {
            return Ok(output);
        }

        let failure_class = self
            .detect_index_lock(cwd)
            .map_or(FailureClass::Other, |lock_path| FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            });

        Err(CommandError::from_git_failure(
            output.command,
            output.exit_code,
            &output.stdout,
            &output.stderr,
            failure_class,
        ))
    }

    /// Runs a read-only `git config` probe with `GIT_CONFIG` cleared and optional
    /// discovery ceiling enforcement via `GIT_CEILING_DIRECTORIES`.
    pub(crate) fn run_git_config_probe<I, S>(
        &self,
        cwd: &Path,
        ceiling_dir: Option<&Path>,
        args: I,
    ) -> Result<ProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let args_vec = collect_args(args);
        let (executable, display_command) = self.prepare_git_invocation(&args_vec)?;
        let mut command =
            self.build_git_config_probe_command(executable, cwd, ceiling_dir, &args_vec);
        spawn_git_output(&mut command, display_command)
    }

    /// Runs a cancellable read-only `git config` probe with `GIT_CONFIG` cleared.
    pub(crate) fn run_git_cancellable_config_probe<I, S>(
        &self,
        cwd: &Path,
        ceiling_dir: Option<&Path>,
        args: I,
        cancel: &Arc<ProcessCancelToken>,
    ) -> CancellableGitOutcome
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        if cancel.is_cancelled() {
            return CancellableGitOutcome::Cancelled;
        }
        let args_vec = collect_args(args);
        let (executable, display_command) = match self.prepare_git_invocation(&args_vec) {
            Ok(prepared) => prepared,
            Err(error) => return CancellableGitOutcome::Completed(Err(error)),
        };
        let mut command =
            self.build_git_config_probe_command(executable, cwd, ceiling_dir, &args_vec);
        command.process_group(0);
        match spawn_git_output_cancellable(&mut command, display_command, cancel) {
            Ok(Some(output)) => CancellableGitOutcome::Completed(Ok(output)),
            Ok(None) => CancellableGitOutcome::Cancelled,
            Err(error) => CancellableGitOutcome::Completed(Err(error)),
        }
    }

    fn prepare_git_invocation(&self, args: &[OsString]) -> Result<(&Path, String), CommandError> {
        let executable = self
            .shell_env
            .executable(ExecutableKind::Git)
            .ok_or_else(|| {
                CommandError::executable_not_found(
                    ExecutableKind::Git.binary_name(),
                    self.shell_env.path_source(),
                )
            })?;
        let display_command = format_command_line(ExecutableKind::Git.binary_name(), args);
        Ok((executable, display_command))
    }

    /// Resolves `path` to its canonical git working-copy root using
    /// `git rev-parse --show-toplevel`, rejecting non-repositories and bare
    /// repositories without a working tree.
    pub(crate) fn resolve_working_copy_root(&self, path: &Path) -> Result<PathBuf, CommandError> {
        if !path.is_dir() {
            return Err(CommandError::not_a_repository(
                path,
                format!("Path `{}` is not an existing directory.", path.display()),
                None,
            ));
        }

        let output =
            self.run_git_output(path, GitRunMode::Read, ["rev-parse", "--show-toplevel"])?;
        if !output.success {
            let mut error = CommandError::from_git_failure(
                output.command,
                output.exit_code,
                &output.stdout,
                &output.stderr,
                FailureClass::Other,
            );
            error.message = format!("Could not open `{}`: {}", path.display(), error.message);
            return Err(error);
        }

        let trimmed = strip_single_trailing_lf(&output.stdout);
        if trimmed.is_empty() {
            return Err(CommandError::not_a_repository(
                path,
                "Git did not return a working tree path.".to_owned(),
                Some(output.command),
            ));
        }

        let toplevel = Path::new(OsStr::from_bytes(trimmed));
        let resolved = if toplevel.is_absolute() {
            toplevel.to_path_buf()
        } else {
            path.join(toplevel)
        };
        fs::canonicalize(&resolved).map_err(|error| {
            CommandError::not_a_repository(
                path,
                format!("Failed to canonicalize `{}`: {error}", resolved.display()),
                Some(output.command),
            )
        })
    }

    /// Resolves `path` to both its canonical working-copy root and its canonical
    /// shared Git common directory (`--git-common-dir`).
    pub(crate) fn resolve_working_copy_paths(
        &self,
        path: &Path,
    ) -> Result<(PathBuf, PathBuf), CommandError> {
        let canonical_root = self.resolve_working_copy_root(path)?;
        let common_output = self.run_git_output(
            &canonical_root,
            GitRunMode::Read,
            ["rev-parse", "--git-common-dir"],
        )?;
        if !common_output.success {
            let mut error = CommandError::from_git_failure(
                common_output.command,
                common_output.exit_code,
                &common_output.stdout,
                &common_output.stderr,
                FailureClass::Other,
            );
            error.message = format!(
                "Could not resolve common git directory for `{}`: {}",
                canonical_root.display(),
                error.message
            );
            return Err(error);
        }
        let common_trimmed = strip_single_trailing_lf(&common_output.stdout);
        if common_trimmed.is_empty() {
            return Err(CommandError::internal(format!(
                "Git did not return a common directory for `{}`.",
                canonical_root.display()
            )));
        }
        let raw_common = Path::new(OsStr::from_bytes(common_trimmed));
        let resolved_common = if raw_common.is_absolute() {
            raw_common.to_path_buf()
        } else {
            canonical_root.join(raw_common)
        };
        let canonical_common = fs::canonicalize(&resolved_common).map_err(|error| {
            CommandError::internal(format!(
                "Failed to canonicalize `{}`: {error}",
                resolved_common.display()
            ))
        })?;
        Ok((canonical_root, canonical_common))
    }

    /// Checks whether `git rev-parse --git-path index.lock` exists on disk.
    /// Never modifies or deletes the lock file.
    pub(crate) fn detect_index_lock(&self, cwd: &Path) -> Option<PathBuf> {
        let output = self
            .run_git_output(
                cwd,
                GitRunMode::Read,
                ["rev-parse", "--git-path", "index.lock"],
            )
            .ok()?;
        if !output.success {
            return None;
        }
        let trimmed = strip_single_trailing_lf(&output.stdout);
        if trimmed.is_empty() {
            return None;
        }
        let raw_path = Path::new(OsStr::from_bytes(trimmed));
        let resolved = if raw_path.is_absolute() {
            raw_path.to_path_buf()
        } else {
            cwd.join(raw_path)
        };
        resolved.try_exists().ok()?.then_some(resolved)
    }

    /// Runs `gh` non-interactively with an argument array in `cwd`.
    pub(crate) fn run_gh<I, S>(&self, cwd: &Path, args: I) -> Result<ProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.run_tool(ExecutableKind::Gh, cwd, args)
    }

    /// Runs `gh` and returns raw stdout/stderr/exit status even on non-zero exits.
    pub(crate) fn run_gh_output<I, S>(
        &self,
        cwd: &Path,
        args: I,
    ) -> Result<ProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.run_tool_output(ExecutableKind::Gh, cwd, args)
    }

    /// Runs `paradev` non-interactively with an argument array in `cwd`.
    pub(crate) fn run_paradev<I, S>(
        &self,
        cwd: &Path,
        args: I,
    ) -> Result<ProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.run_tool(ExecutableKind::Paradev, cwd, args)
    }

    /// Runs `paradev` and returns raw stdout/stderr/exit status even on non-zero exits.
    pub(crate) fn run_paradev_output<I, S>(
        &self,
        cwd: &Path,
        args: I,
    ) -> Result<ProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.run_tool_output(ExecutableKind::Paradev, cwd, args)
    }

    fn run_tool<I, S>(
        &self,
        kind: ExecutableKind,
        cwd: &Path,
        args: I,
    ) -> Result<ProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let output = self.run_tool_output(kind, cwd, args)?;
        if output.success {
            Ok(output)
        } else {
            Err(CommandError::from_process_failure(
                kind.binary_name(),
                output.command,
                output.exit_code,
                &output.stdout,
                &output.stderr,
            ))
        }
    }

    fn run_tool_output<I, S>(
        &self,
        kind: ExecutableKind,
        cwd: &Path,
        args: I,
    ) -> Result<ProcessOutput, CommandError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let args_vec = collect_args(args);
        let binary = kind.binary_name();
        let executable = self.shell_env.executable(kind).ok_or_else(|| {
            CommandError::executable_not_found(binary, self.shell_env.path_source())
        })?;
        let display_command = format_command_line(binary, &args_vec);

        let mut command = Command::new(executable);
        command
            .args(&args_vec)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("PATH", self.shell_env.path())
            .env("GIT_TERMINAL_PROMPT", "0");
        if kind == ExecutableKind::Gh {
            // Forced terminal colors can prefix piped JSON with ANSI escapes even with NO_COLOR.
            command
                .env("GH_PROMPT_DISABLED", "1")
                .env_remove("CLICOLOR_FORCE")
                .env_remove("GH_FORCE_TTY")
                .env("NO_COLOR", "1");
        }
        let raw = command
            .output()
            .map_err(|error| CommandError::spawn_failed(display_command.clone(), &error))?;

        Ok(ProcessOutput {
            stdout: raw.stdout,
            stderr: raw.stderr,
            exit_code: raw.status.code(),
            success: raw.status.success(),
            command: display_command,
        })
    }
    fn build_git_command(
        &self,
        executable: &Path,
        cwd: &Path,
        mode: GitRunMode,
        args: &[OsString],
    ) -> Command {
        let mut command = Command::new(executable);
        command
            .args(args)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Clear repository-selection and discovery-ceiling overrides so
            // opening or running git in one directory (including nested folders)
            // cannot be redirected or stopped by an inherited environment setting.
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_COMMON_DIR")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_OBJECT_DIRECTORY")
            .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
            .env_remove("GIT_CEILING_DIRECTORIES")
            .env_remove("GIT_LITERAL_PATHSPECS")
            .env_remove("GIT_GLOB_PATHSPECS")
            .env_remove("GIT_NOGLOB_PATHSPECS")
            .env_remove("GIT_ICASE_PATHSPECS")
            .env("PATH", self.shell_env.path())
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ASKPASS", "")
            .env("SSH_ASKPASS", "")
            .env("SSH_ASKPASS_REQUIRE", "never")
            .env("GIT_EDITOR", ":")
            .env("GIT_SEQUENCE_EDITOR", ":");

        match mode {
            GitRunMode::Read => {
                command.env("GIT_OPTIONAL_LOCKS", "0");
            }
            GitRunMode::Mutation => {}
        }

        command
    }

    fn build_git_config_probe_command(
        &self,
        executable: &Path,
        cwd: &Path,
        ceiling_dir: Option<&Path>,
        args: &[OsString],
    ) -> Command {
        let mut command = self.build_git_command(executable, cwd, GitRunMode::Read, args);
        command.env_remove("GIT_CONFIG");
        if let Some(ceiling) = ceiling_dir {
            command.env("GIT_CEILING_DIRECTORIES", ceiling);
        }
        command
    }
}

struct RawCappedOutput {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    exit_code: Option<i32>,
    success: bool,
    truncated: bool,
    command: String,
}

fn classify_capped_exit(
    hit_limit: bool,
    terminated_for_limit: bool,
    exit_code: Option<i32>,
    succeeded: bool,
) -> (bool, bool, Option<i32>) {
    if terminated_for_limit {
        (false, true, None)
    } else if succeeded {
        (true, hit_limit, exit_code)
    } else {
        (false, false, exit_code)
    }
}

fn spawn_git_output_capped(
    command: &mut Command,
    display_command: String,
    max_bytes: usize,
) -> Result<RawCappedOutput, CommandError> {
    let mut child = command
        .spawn()
        .map_err(|error| CommandError::spawn_failed(display_command.clone(), &error))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let (stdout, stderr, hit_limit, terminated_for_limit, status_res) =
        std::thread::scope(|scope| {
            let stderr_handle = scope.spawn(move || {
                let mut buf = Vec::new();
                if let Some(mut pipe) = stderr_pipe {
                    let _ = pipe.read_to_end(&mut buf);
                }
                buf
            });

            let mut stdout_buf = Vec::new();
            let mut hit_limit = false;
            if let Some(pipe) = stdout_pipe {
                let limit = u64::try_from(max_bytes)
                    .unwrap_or(u64::MAX)
                    .saturating_add(1);
                let _ = pipe.take(limit).read_to_end(&mut stdout_buf);
                if stdout_buf.len() > max_bytes {
                    stdout_buf.truncate(max_bytes);
                    hit_limit = true;
                }
            }

            let (terminated_for_limit, status) = if hit_limit {
                match child.try_wait() {
                    Ok(Some(existing)) => (false, Ok(existing)),
                    Ok(None) => {
                        let _ = child.kill();
                        (true, child.wait())
                    }
                    Err(error) => (false, Err(error)),
                }
            } else {
                (false, child.wait())
            };
            let stderr_buf = stderr_handle.join().unwrap_or_default();
            (
                stdout_buf,
                stderr_buf,
                hit_limit,
                terminated_for_limit,
                status,
            )
        });

    if terminated_for_limit {
        let (success, truncated, exit_code) = classify_capped_exit(hit_limit, true, None, false);
        return Ok(RawCappedOutput {
            stdout,
            stderr,
            exit_code,
            success,
            truncated,
            command: display_command,
        });
    }

    let status =
        status_res.map_err(|error| CommandError::spawn_failed(display_command.clone(), &error))?;
    let (success, truncated, exit_code) =
        classify_capped_exit(hit_limit, false, status.code(), status.success());
    Ok(RawCappedOutput {
        stdout,
        stderr,
        exit_code,
        success,
        truncated,
        command: display_command,
    })
}

fn set_nonblocking<Fd: std::os::fd::AsFd>(fd: &Fd) {
    if let Ok(flags) = fcntl_getfl(fd) {
        let _ = fcntl_setfl(fd, flags | OFlags::NONBLOCK);
    }
}

fn drain_pipe_nonblocking<R: Read>(reader: &mut Option<R>, buffer: &mut Vec<u8>) {
    let Some(stream) = reader.as_mut() else {
        return;
    };
    let mut chunk = [0_u8; 4096];
    for _ in 0..MAX_CHUNKS_PER_POLL {
        match stream.read(&mut chunk) {
            Ok(0) => {
                *reader = None;
                break;
            }
            Ok(count) => buffer.extend_from_slice(&chunk[..count]),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => {
                *reader = None;
                break;
            }
        }
    }
}

fn wait_for_process_group_exit(
    raw_pgid: Option<i32>,
    cancelled_at: &mut Option<Instant>,
    sigkill_sent: &mut bool,
) {
    let Some(pgid) = raw_pgid.and_then(Pid::from_raw) else {
        return;
    };
    let started_cancel = *cancelled_at.get_or_insert_with(Instant::now);
    let mut sigkill_at = if *sigkill_sent {
        Some(Instant::now())
    } else {
        None
    };

    loop {
        if test_kill_process_group(pgid).is_err() {
            return;
        }
        if !*sigkill_sent && started_cancel.elapsed() >= CANCEL_KILL_GRACE {
            let _ = kill_process_group(pgid, Signal::KILL);
            *sigkill_sent = true;
            sigkill_at = Some(Instant::now());
        }
        if sigkill_at.is_some_and(|at| at.elapsed() >= POST_SIGKILL_WAIT_CAP) {
            return;
        }
        std::thread::sleep(CANCEL_POLL_INTERVAL);
    }
}

fn spawn_git_output_cancellable(
    command: &mut Command,
    display_command: String,
    cancel: &ProcessCancelToken,
) -> Result<Option<ProcessOutput>, CommandError> {
    let mut child = command
        .spawn()
        .map_err(|error| CommandError::spawn_failed(display_command.clone(), &error))?;

    let raw_pgid = i32::try_from(child.id()).ok();
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    if let Some(pipe) = stdout_pipe.as_ref() {
        set_nonblocking(pipe);
    }
    if let Some(pipe) = stderr_pipe.as_ref() {
        set_nonblocking(pipe);
    }

    let mut cancelled_at = {
        let mut guard = cancel.state.lock().unwrap_or_else(PoisonError::into_inner);
        if guard.cancelled {
            if let Some(pgid) = raw_pgid.and_then(Pid::from_raw) {
                let _ = kill_process_group(pgid, Signal::TERM);
            }
            Some(Instant::now())
        } else {
            guard.active_pgid = raw_pgid;
            None
        }
    };

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut sigkill_sent = false;

    let exit_status = loop {
        drain_pipe_nonblocking(&mut stdout_pipe, &mut stdout);
        drain_pipe_nonblocking(&mut stderr_pipe, &mut stderr);

        let (wait_result, cancelled_now) = {
            let mut guard = cancel.state.lock().unwrap_or_else(PoisonError::into_inner);
            let wait_result = child.try_wait();
            if matches!(wait_result, Ok(Some(_)) | Err(_)) {
                guard.active_pgid = None;
            }
            (wait_result, guard.cancelled)
        };

        match wait_result {
            Ok(Some(status)) => {
                if cancelled_now {
                    wait_for_process_group_exit(raw_pgid, &mut cancelled_at, &mut sigkill_sent);
                    return Ok(None);
                }
                break status;
            }
            Ok(None) => {
                if cancelled_now {
                    let started_cancel = *cancelled_at.get_or_insert_with(Instant::now);
                    if !sigkill_sent && started_cancel.elapsed() >= CANCEL_KILL_GRACE {
                        if let Some(pgid) = raw_pgid.and_then(Pid::from_raw) {
                            let _ = kill_process_group(pgid, Signal::KILL);
                        }
                        let _ = child.kill();
                        sigkill_sent = true;
                    }
                    std::thread::sleep(CANCEL_POLL_INTERVAL);
                } else {
                    let guard = cancel.state.lock().unwrap_or_else(PoisonError::into_inner);
                    if !guard.cancelled {
                        let _ = cancel.cv.wait_timeout(guard, CANCEL_POLL_INTERVAL);
                    }
                }
            }
            Err(error) => {
                if cancelled_now {
                    wait_for_process_group_exit(raw_pgid, &mut cancelled_at, &mut sigkill_sent);
                    return Ok(None);
                }
                return Err(CommandError::spawn_failed(display_command, &error));
            }
        }
    };

    let drain_deadline = Instant::now() + POST_EXIT_DRAIN_CAP;
    while Instant::now() < drain_deadline && (stdout_pipe.is_some() || stderr_pipe.is_some()) {
        let prev_out = stdout.len();
        let prev_err = stderr.len();
        drain_pipe_nonblocking(&mut stdout_pipe, &mut stdout);
        drain_pipe_nonblocking(&mut stderr_pipe, &mut stderr);
        if stdout.len() == prev_out && stderr.len() == prev_err {
            break;
        }
    }

    Ok(Some(ProcessOutput {
        stdout,
        stderr,
        exit_code: exit_status.code(),
        success: exit_status.success(),
        command: display_command,
    }))
}

fn spawn_git_output(
    command: &mut Command,
    display_command: String,
) -> Result<ProcessOutput, CommandError> {
    let raw = command
        .output()
        .map_err(|error| CommandError::spawn_failed(display_command.clone(), &error))?;

    Ok(ProcessOutput {
        stdout: raw.stdout,
        stderr: raw.stderr,
        exit_code: raw.status.code(),
        success: raw.status.success(),
        command: display_command,
    })
}

fn spawn_git_output_with_stdin(
    command: &mut Command,
    display_command: String,
    stdin_bytes: &[u8],
) -> Result<ProcessOutput, CommandError> {
    command.stdin(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| CommandError::spawn_failed(display_command.clone(), &error))?;

    let output = if let Some(mut stdin) = child.stdin.take() {
        std::thread::scope(|scope| {
            let writer = match std::thread::Builder::new()
                .name("canopy-git-stdin".to_owned())
                .spawn_scoped(scope, move || {
                    let result = stdin.write_all(stdin_bytes);
                    drop(stdin);
                    result
                }) {
                Ok(handle) => handle,
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(CommandError::spawn_failed(display_command.clone(), &error));
                }
            };
            // `wait_with_output()` drains stdout/stderr concurrently while the
            // scoped thread feeds stdin, preventing pipe-buffer deadlocks.
            let raw = child
                .wait_with_output()
                .map_err(|error| CommandError::spawn_failed(display_command.clone(), &error))?;
            if let Ok(Err(err)) = writer.join()
                && err.kind() != io::ErrorKind::BrokenPipe
            {
                return Err(CommandError::spawn_failed(display_command.clone(), &err));
            }
            Ok(raw)
        })?
    } else {
        child
            .wait_with_output()
            .map_err(|error| CommandError::spawn_failed(display_command.clone(), &error))?
    };

    Ok(ProcessOutput {
        stdout: output.stdout,
        stderr: output.stderr,
        exit_code: output.status.code(),
        success: output.status.success(),
        command: display_command,
    })
}

fn collect_args<I, S>(args: I) -> Vec<OsString>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    args.into_iter()
        .map(|arg| arg.as_ref().to_os_string())
        .collect()
}

fn strip_single_trailing_lf(bytes: &[u8]) -> &[u8] {
    bytes.strip_suffix(b"\n").unwrap_or(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_env::{PathSource, ResolvedExecutables};
    use std::fs::File;
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    use tempfile::TempDir;

    fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        let mut file = File::create(&path).expect("create script");
        file.write_all(body.as_bytes()).expect("write script");
        let mut perms = fs::metadata(&path).expect("stat script").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).expect("chmod script");
        path
    }

    fn real_git_runner() -> ProcessRunner {
        let env = ShellEnv::detect();
        assert!(
            env.executable(ExecutableKind::Git).is_some(),
            "system must have a working git executable for integration tests"
        );
        ProcessRunner::new(Arc::new(env))
    }

    fn init_throwaway_repo(runner: &ProcessRunner, dir: &Path) {
        runner
            .run_git(dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        fs::write(dir.join("README.md"), "hello\n").expect("write README");
        runner
            .run_git(dir, GitRunMode::Mutation, ["add", "README.md"])
            .expect("git add");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                [
                    "-c",
                    "user.email=canopy@example.com",
                    "-c",
                    "user.name=Canopy Test",
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "-m",
                    "initial",
                ],
            )
            .expect("git commit");
    }

    #[test]
    fn fake_git_receives_non_interactive_env_closed_stdin_and_verbatim_args() {
        let temp = TempDir::new().expect("temp dir");
        let counter_file = temp.path().join("invocations");
        let stdin_file = temp.path().join("stdin.bin");
        let script = format!(
            "#!/bin/sh
printf '1\\n' >> \"{counter}\"
/bin/cat > \"{stdin}\" || exit 1
printf 'PROMPT=%s\\n' \"$GIT_TERMINAL_PROMPT\"
printf 'EDITOR=%s\\n' \"$GIT_EDITOR\"
printf 'SEQ_EDITOR=%s\\n' \"$GIT_SEQUENCE_EDITOR\"
printf 'OPT_LOCKS=%s\\n' \"${{GIT_OPTIONAL_LOCKS-unset}}\"
printf 'ARGC=%s\\n' \"$#\"
for arg in \"$@\"; do
  printf 'ARG=%s\\n' \"$arg\"
done
",
            counter = counter_file.display(),
            stdin = stdin_file.display()
        );
        let fake_git = write_script(temp.path(), "git", &script);
        let env = ShellEnv::with_executables(
            temp.path().as_os_str().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(fake_git),
                gh: None,
                paradev: None,
            },
        );
        let runner = ProcessRunner::new(Arc::new(env));

        let unusual_args = [
            "commit",
            "-m",
            "feat: keep 'quotes' \"double\" $HOME `id` ; rm -rf /",
            "--",
            "file with spaces & unicode café.txt",
        ];
        let read_out = runner
            .run_git(temp.path(), GitRunMode::Read, unusual_args)
            .expect("run fake git read");
        let read_stdout = String::from_utf8_lossy(&read_out.stdout);
        assert!(read_stdout.contains("PROMPT=0\n"));
        assert!(read_stdout.contains("EDITOR=:\n"));
        assert!(read_stdout.contains("SEQ_EDITOR=:\n"));
        assert!(read_stdout.contains("OPT_LOCKS=0\n"));
        assert!(read_stdout.contains("ARGC=5\n"));
        assert!(read_stdout.contains("ARG=feat: keep 'quotes' \"double\" $HOME `id` ; rm -rf /\n"));
        assert!(read_stdout.contains("ARG=file with spaces & unicode café.txt\n"));
        assert!(
            read_out.stderr.is_empty(),
            "unexpected stderr from fake git: {}",
            String::from_utf8_lossy(&read_out.stderr)
        );
        assert_eq!(fs::read(&stdin_file).expect("read stdin"), b"");

        let read_command = runner.build_git_command(
            temp.path(),
            temp.path(),
            GitRunMode::Read,
            &[OsString::from("status")],
        );
        let read_envs: Vec<(&OsStr, Option<&OsStr>)> = read_command.get_envs().collect();
        assert!(read_envs.contains(&(OsStr::new("GIT_OPTIONAL_LOCKS"), Some(OsStr::new("0")))));

        let mutation_command = runner.build_git_command(
            temp.path(),
            temp.path(),
            GitRunMode::Mutation,
            &[OsString::from("status")],
        );
        assert!(
            !mutation_command
                .get_envs()
                .any(|(key, _)| key == OsStr::new("GIT_OPTIONAL_LOCKS")),
            "mutation mode must not set or override GIT_OPTIONAL_LOCKS"
        );

        let expected_mutation_opt_locks =
            std::env::var("GIT_OPTIONAL_LOCKS").unwrap_or_else(|_| "unset".to_owned());
        let mutation_out = runner
            .run_git(temp.path(), GitRunMode::Mutation, ["status"])
            .expect("run fake git mutation");
        let mutation_stdout = String::from_utf8_lossy(&mutation_out.stdout);
        assert!(mutation_stdout.contains(&format!("OPT_LOCKS={expected_mutation_opt_locks}\n")));
        assert_eq!(
            fs::read_to_string(&counter_file)
                .expect("read counter")
                .lines()
                .count(),
            2
        );
    }

    #[test]
    fn failed_git_command_is_never_retried() {
        let temp = TempDir::new().expect("temp dir");
        let counter_file = temp.path().join("invocations");
        let script = format!(
            "#!/bin/sh
printf '1\\n' >> \"{counter}\"
printf 'fatal: simulated failure\\n' >&2
exit 128
",
            counter = counter_file.display()
        );
        let fake_git = write_script(temp.path(), "git", &script);
        let env = ShellEnv::with_executables(
            temp.path().as_os_str().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(fake_git),
                gh: None,
                paradev: None,
            },
        );
        let runner = ProcessRunner::new(Arc::new(env));

        let err = runner
            .run_git(temp.path(), GitRunMode::Mutation, ["push"])
            .expect_err("expected failure");
        assert_eq!(err.failure_class, FailureClass::Other);
        assert_eq!(err.exit_code, Some(128));
        assert!(err.output.contains("simulated failure"));
        // 1 call for `git push`, plus 1 read-only `git rev-parse --git-path index.lock`.
        // The failed `push` itself was never retried.
        assert_eq!(
            fs::read_to_string(&counter_file)
                .expect("read counter")
                .lines()
                .count(),
            2
        );
    }

    #[test]
    fn runs_gh_and_paradev_with_argument_arrays_and_errors_when_missing() {
        // Give the runner inherited overrides without changing other tests' environment.
        if std::env::var("CLICOLOR_FORCE").as_deref() != Ok("1")
            || std::env::var("GH_FORCE_TTY").as_deref() != Ok("1")
        {
            let output = Command::new(std::env::current_exe().expect("test binary"))
                .arg("--exact")
                .arg(std::thread::current().name().expect("test name"))
                .env("CLICOLOR_FORCE", "1")
                .env("GH_FORCE_TTY", "1")
                .output()
                .expect("run with forced terminal output");
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("1 passed"),
                "{stdout}{}",
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }

        let temp = TempDir::new().expect("temp dir");
        let fake_gh = write_script(
            temp.path(),
            "gh",
            r#"#!/bin/sh
if [ "$NO_COLOR" != 1 ] || [ -n "$CLICOLOR_FORCE" ] || [ -n "$GH_FORCE_TTY" ]; then
  printf '\033[1;37m'
fi
printf 'GH:%s|%s\n' "$GIT_TERMINAL_PROMPT" "$*"
"#,
        );
        let fake_paradev = write_script(
            temp.path(),
            "paradev",
            "#!/bin/sh\nprintf 'PARADEV:%s\\n' \"$1\"\n",
        );
        let env = ShellEnv::with_executables(
            temp.path().as_os_str().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: None,
                gh: Some(fake_gh),
                paradev: Some(fake_paradev),
            },
        );
        let runner = ProcessRunner::new(Arc::new(env));

        let gh_out = runner
            .run_gh(temp.path(), ["api", "graphql", "-f", "query=q"])
            .expect("run fake gh");
        assert_eq!(
            String::from_utf8_lossy(&gh_out.stdout),
            "GH:0|api graphql -f query=q\n"
        );

        let paradev_out = runner
            .run_paradev(temp.path(), ["ws list --local"])
            .expect("run fake paradev");
        assert_eq!(
            String::from_utf8_lossy(&paradev_out.stdout),
            "PARADEV:ws list --local\n"
        );

        let missing_git = runner
            .run_git(temp.path(), GitRunMode::Read, ["status"])
            .expect_err("missing git should error");
        assert!(missing_git.message.contains("`git`"));
    }

    #[test]
    fn resolves_working_copy_root_and_rejects_non_repositories() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let nested_dir = repo_dir.join("nested").join("deep");
        fs::create_dir_all(&nested_dir).expect("create nested dirs");
        init_throwaway_repo(&runner, &repo_dir);

        let expected_root = fs::canonicalize(&repo_dir).expect("canonical repo root");
        assert_eq!(
            runner
                .resolve_working_copy_root(&repo_dir)
                .expect("resolve root"),
            expected_root
        );
        assert_eq!(
            runner
                .resolve_working_copy_root(&nested_dir)
                .expect("resolve nested"),
            expected_root
        );

        let non_repo = temp.path().join("plain-folder");
        fs::create_dir_all(&non_repo).expect("create plain folder");
        let err = runner
            .resolve_working_copy_root(&non_repo)
            .expect_err("non-repo must fail");
        assert_eq!(err.exit_code, Some(128));
        assert_ne!(err.output, "");
        assert!(err.message.contains(&non_repo.display().to_string()));
        assert!(err.message.contains(&err.output));

        let missing_dir = temp.path().join("does-not-exist");
        let missing_err = runner
            .resolve_working_copy_root(&missing_dir)
            .expect_err("missing dir must fail");
        assert_eq!(missing_err.exit_code, None);
        assert!(
            missing_err
                .message
                .contains("not inside a git working copy")
        );
    }

    #[test]
    fn resolve_working_copy_root_preserves_git_diagnostic_and_exit_code() {
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("existing-folder");
        fs::create_dir_all(&repo_dir).expect("create folder");
        let fake_git = write_script(
            temp.path(),
            "git",
            "#!/bin/sh\nprintf 'fatal: detected dubious ownership in repository\\n' >&2\nexit 128\n",
        );
        let env = ShellEnv::with_executables(
            temp.path().as_os_str().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(fake_git),
                gh: None,
                paradev: None,
            },
        );
        let runner = ProcessRunner::new(Arc::new(env));

        let err = runner
            .resolve_working_copy_root(&repo_dir)
            .expect_err("failed probe must return error");
        assert_eq!(err.exit_code, Some(128));
        assert!(err.output.contains("dubious ownership"));
        assert!(err.message.contains(&repo_dir.display().to_string()));
        assert!(err.message.contains("dubious ownership"));
    }

    #[test]
    fn reports_index_locked_with_lock_path_and_never_deletes_lock_file() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        fs::create_dir_all(&repo_dir).expect("create repo dir");
        init_throwaway_repo(&runner, &repo_dir);

        let lock_rel = runner
            .run_git(
                &repo_dir,
                GitRunMode::Read,
                ["rev-parse", "--git-path", "index.lock"],
            )
            .expect("resolve index.lock path");
        let lock_path = repo_dir
            .join(String::from_utf8_lossy(strip_single_trailing_lf(&lock_rel.stdout)).as_ref());
        fs::write(&lock_path, "locked by another process\n").expect("create index.lock");
        assert!(lock_path.exists());

        fs::write(repo_dir.join("dirty.txt"), "change\n").expect("write dirty file");

        // Reads run with GIT_OPTIONAL_LOCKS=0 and succeed even while index.lock exists.
        runner
            .run_git(
                &repo_dir,
                GitRunMode::Read,
                ["status", "--porcelain=v2", "-z"],
            )
            .expect("read succeeds with index.lock held");

        // Mutations fail with IndexLocked and preserve the lock file.
        let err = runner
            .run_git(&repo_dir, GitRunMode::Mutation, ["add", "dirty.txt"])
            .expect_err("mutation must fail while index.lock is held");

        assert_eq!(
            err.failure_class,
            FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            }
        );
        assert_ne!(err.output, "");
        assert!(
            err.command
                .as_deref()
                .is_some_and(|cmd| cmd.contains("git add dirty.txt"))
        );
        assert!(lock_path.exists(), "Canopy must never delete index.lock");
    }

    #[test]
    fn detects_index_lock_in_linked_worktree() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let main_repo = temp.path().join("main-repo");
        let worktree_dir = temp.path().join("linked-wt");
        fs::create_dir_all(&main_repo).expect("create main repo dir");
        init_throwaway_repo(&runner, &main_repo);

        runner
            .run_git(
                &main_repo,
                GitRunMode::Mutation,
                [
                    OsStr::new("-c"),
                    OsStr::new("core.hooksPath=/dev/null"),
                    OsStr::new("worktree"),
                    OsStr::new("add"),
                    OsStr::new("-b"),
                    OsStr::new("feature"),
                    worktree_dir.as_os_str(),
                ],
            )
            .expect("create linked worktree");

        let lock_output = runner
            .run_git(
                &worktree_dir,
                GitRunMode::Read,
                ["rev-parse", "--git-path", "index.lock"],
            )
            .expect("resolve worktree index.lock");
        let raw_lock = Path::new(OsStr::from_bytes(strip_single_trailing_lf(
            &lock_output.stdout,
        )));
        let lock_path = if raw_lock.is_absolute() {
            raw_lock.to_path_buf()
        } else {
            worktree_dir.join(raw_lock)
        };
        fs::write(&lock_path, "locked\n").expect("create worktree index.lock");
        fs::write(worktree_dir.join("wt.txt"), "worktree change\n").expect("write wt file");

        let err = runner
            .run_git(&worktree_dir, GitRunMode::Mutation, ["add", "wt.txt"])
            .expect_err("worktree mutation must fail with IndexLocked");

        assert_eq!(
            err.failure_class,
            FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            }
        );
        assert!(lock_path.exists());
    }

    #[test]
    fn strip_single_trailing_lf_preserves_cr_and_extra_newlines_in_paths() {
        assert_eq!(strip_single_trailing_lf(b"/tmp/repo\n"), b"/tmp/repo");
        assert_eq!(strip_single_trailing_lf(b"/tmp/repo\r\n"), b"/tmp/repo\r");
        assert_eq!(strip_single_trailing_lf(b"/tmp/repo\n\n"), b"/tmp/repo\n");
    }

    #[test]
    fn git_command_removes_inherited_repository_selection_env_vars() {
        let runner = real_git_runner();
        let command = runner.build_git_command(
            Path::new("git"),
            Path::new("."),
            GitRunMode::Read,
            &[OsString::from("status")],
        );
        let envs: Vec<(&OsStr, Option<&OsStr>)> = command.get_envs().collect();
        for key in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_COMMON_DIR",
            "GIT_INDEX_FILE",
            "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_CEILING_DIRECTORIES",
            "GIT_LITERAL_PATHSPECS",
            "GIT_GLOB_PATHSPECS",
            "GIT_NOGLOB_PATHSPECS",
            "GIT_ICASE_PATHSPECS",
        ] {
            assert!(
                envs.contains(&(OsStr::new(key), None)),
                "expected `{key}` to be explicitly removed from child env"
            );
        }
    }

    #[test]
    fn git_config_probe_clears_git_config_and_sets_ceiling_directory() {
        let runner = real_git_runner();
        let ceiling = Path::new("/tmp/enclosing");
        let bounded = runner.build_git_config_probe_command(
            Path::new("git"),
            Path::new("."),
            Some(ceiling),
            &[OsString::from("config")],
        );
        let bounded_envs: Vec<(&OsStr, Option<&OsStr>)> = bounded.get_envs().collect();
        assert!(bounded_envs.contains(&(OsStr::new("GIT_CONFIG"), None)));
        assert!(bounded_envs.contains(&(
            OsStr::new("GIT_CEILING_DIRECTORIES"),
            Some(ceiling.as_os_str()),
        )));

        let unbounded = runner.build_git_config_probe_command(
            Path::new("git"),
            Path::new("."),
            None,
            &[OsString::from("config")],
        );
        let unbounded_envs: Vec<(&OsStr, Option<&OsStr>)> = unbounded.get_envs().collect();
        assert!(unbounded_envs.contains(&(OsStr::new("GIT_CONFIG"), None)));
        assert!(unbounded_envs.contains(&(OsStr::new("GIT_CEILING_DIRECTORIES"), None)));
    }

    #[test]
    fn capped_exit_classification_preserves_independent_nonzero_exit() {
        assert_eq!(
            classify_capped_exit(true, true, Some(1), false),
            (false, true, None)
        );
        assert_eq!(
            classify_capped_exit(true, false, Some(23), false),
            (false, false, Some(23))
        );
        assert_eq!(
            classify_capped_exit(true, false, Some(0), true),
            (true, true, Some(0))
        );
        assert_eq!(
            classify_capped_exit(false, false, Some(0), true),
            (true, false, Some(0))
        );
    }

    #[test]
    fn run_git_output_with_stdin_passes_large_nul_payload_without_deadlock() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        fs::create_dir_all(&repo_dir).expect("create repo dir");
        init_throwaway_repo(&runner, &repo_dir);
        fs::write(repo_dir.join(".gitignore"), "*.ignored\n").expect("write gitignore");

        let mut payload = Vec::new();
        for i in 0..1000 {
            payload.extend_from_slice(format!("dir/file_{i}.ignored\0").as_bytes());
        }
        payload.extend_from_slice(b"README.md\0");

        let output = runner
            .run_git_output_with_stdin(
                &repo_dir,
                GitRunMode::Read,
                ["check-ignore", "--stdin", "-z"],
                &payload,
            )
            .expect("check-ignore succeeds");
        assert!(output.success);
        let ignored: Vec<&[u8]> = output
            .stdout
            .split(|&b| b == 0)
            .filter(|entry| !entry.is_empty())
            .collect();
        assert_eq!(ignored.len(), 1000);
        assert!(!ignored.contains(&b"README.md".as_slice()));
    }

    #[test]
    fn run_git_with_stdin_reports_index_locked_and_preserves_lock_file() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        fs::create_dir_all(&repo_dir).expect("create repo dir");
        init_throwaway_repo(&runner, &repo_dir);

        let lock_rel = runner
            .run_git(
                &repo_dir,
                GitRunMode::Read,
                ["rev-parse", "--git-path", "index.lock"],
            )
            .expect("resolve index.lock path");
        let lock_path = repo_dir
            .join(String::from_utf8_lossy(strip_single_trailing_lf(&lock_rel.stdout)).as_ref());
        fs::write(&lock_path, "locked\n").expect("create index.lock");

        fs::write(repo_dir.join("README.md"), "hello\nworld\n").expect("update README");
        let patch = b"diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n hello\n+world\n";
        let err = runner
            .run_git_with_stdin(
                &repo_dir,
                GitRunMode::Mutation,
                ["apply", "--cached", "-"],
                patch,
            )
            .expect_err("apply --cached must fail while index.lock is held");

        assert_eq!(
            err.failure_class,
            FailureClass::IndexLocked {
                lock_path: lock_path.to_string_lossy().into_owned(),
            }
        );
        assert!(lock_path.exists(), "Canopy must never delete index.lock");
    }

    #[test]
    fn run_git_cancellable_completes_when_not_cancelled() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        fs::create_dir_all(&repo_dir).expect("create repo dir");
        init_throwaway_repo(&runner, &repo_dir);

        let cancel = Arc::new(ProcessCancelToken::new());
        let outcome = runner.run_git_cancellable(
            &repo_dir,
            GitRunMode::Read,
            ["rev-parse", "--is-inside-work-tree"],
            &cancel,
        );
        assert!(matches!(
            outcome,
            CancellableGitOutcome::Completed(Ok(ref output))
                if String::from_utf8_lossy(&output.stdout).trim() == "true"
        ));
    }

    #[test]
    fn run_git_cancellable_skips_spawn_when_pre_cancelled() {
        let temp = TempDir::new().expect("temp dir");
        let marker = temp.path().join("spawned");
        let script = format!(
            "#!/bin/sh\n/usr/bin/touch \"{}\"\nexit 0\n",
            marker.display()
        );
        let fake_git = write_script(temp.path(), "git", &script);
        let env = ShellEnv::with_executables(
            temp.path().as_os_str().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(fake_git),
                gh: None,
                paradev: None,
            },
        );
        let runner = ProcessRunner::new(Arc::new(env));

        let cancel = Arc::new(ProcessCancelToken::new());
        cancel.cancel();

        let outcome =
            runner.run_git_cancellable(temp.path(), GitRunMode::Mutation, ["fetch"], &cancel);
        assert!(matches!(outcome, CancellableGitOutcome::Cancelled));
        assert!(!marker.exists(), "pre-cancelled invocation must not spawn");
    }

    #[test]
    fn run_git_cancellable_stops_in_flight_process_via_sigterm() {
        let temp = TempDir::new().expect("temp dir");
        let started_marker = temp.path().join("started");
        let term_marker = temp.path().join("sigterm");
        let script = format!(
            "#!/bin/sh
trap '/usr/bin/touch \"{term}\"; exit 143' TERM
/usr/bin/touch \"{started}\"
/bin/sleep 30 &
wait $!
exit 0
",
            term = term_marker.display(),
            started = started_marker.display()
        );
        let fake_git = write_script(temp.path(), "git", &script);
        let env = ShellEnv::with_executables(
            temp.path().as_os_str().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(fake_git),
                gh: None,
                paradev: None,
            },
        );
        let runner = Arc::new(ProcessRunner::new(Arc::new(env)));
        let cancel = Arc::new(ProcessCancelToken::new());

        let runner_clone = Arc::clone(&runner);
        let cancel_clone = Arc::clone(&cancel);
        let dir = temp.path().to_path_buf();
        let handle = std::thread::spawn(move || {
            runner_clone.run_git_cancellable(&dir, GitRunMode::Mutation, ["fetch"], &cancel_clone)
        });

        let deadline = Instant::now() + Duration::from_secs(5);
        while !started_marker.exists() {
            assert!(Instant::now() < deadline, "fake git did not start in time");
            std::thread::sleep(Duration::from_millis(10));
        }

        let cancel_start = Instant::now();
        cancel.cancel();
        let outcome = handle.join().expect("join runner thread");
        assert!(matches!(outcome, CancellableGitOutcome::Cancelled));
        assert!(
            cancel_start.elapsed() < Duration::from_secs(2),
            "SIGTERM cancellation took too long: {:?}",
            cancel_start.elapsed()
        );
        assert!(
            term_marker.exists(),
            "child process must receive SIGTERM before escalation"
        );
    }

    #[test]
    fn run_git_cancellable_escalates_to_sigkill_when_sigterm_is_trapped() {
        let temp = TempDir::new().expect("temp dir");
        let started_marker = temp.path().join("started");
        let script = format!(
            "#!/bin/sh
trap '' TERM
/usr/bin/touch \"{started}\"
/bin/sleep 30
",
            started = started_marker.display()
        );
        let fake_git = write_script(temp.path(), "git", &script);
        let env = ShellEnv::with_executables(
            temp.path().as_os_str().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(fake_git),
                gh: None,
                paradev: None,
            },
        );
        let runner = Arc::new(ProcessRunner::new(Arc::new(env)));
        let cancel = Arc::new(ProcessCancelToken::new());

        let runner_clone = Arc::clone(&runner);
        let cancel_clone = Arc::clone(&cancel);
        let dir = temp.path().to_path_buf();
        let handle = std::thread::spawn(move || {
            runner_clone.run_git_cancellable(&dir, GitRunMode::Mutation, ["fetch"], &cancel_clone)
        });

        let deadline = Instant::now() + Duration::from_secs(5);
        while !started_marker.exists() {
            assert!(Instant::now() < deadline, "fake git did not start in time");
            std::thread::sleep(Duration::from_millis(10));
        }

        let cancel_start = Instant::now();
        cancel.cancel();
        let outcome = handle.join().expect("join runner thread");
        assert!(matches!(outcome, CancellableGitOutcome::Cancelled));
        assert!(
            cancel_start.elapsed() < Duration::from_secs(3),
            "SIGKILL escalation took too long: {:?}",
            cancel_start.elapsed()
        );
    }

    #[test]
    fn run_git_cancellable_waits_for_and_sigkills_stubborn_descendant_after_leader_exits() {
        let temp = TempDir::new().expect("temp dir");
        let started_marker = temp.path().join("descendant-started");
        let pid_file = temp.path().join("descendant-pid");
        let script = format!(
            "#!/bin/sh
trap 'exit 143' TERM
/bin/sh -c 'trap \"\" TERM; /usr/bin/touch \"{started}\"; exec /bin/sleep 30' &
echo $! > \"{pid_file}\"
wait
",
            started = started_marker.display(),
            pid_file = pid_file.display()
        );
        let fake_git = write_script(temp.path(), "git", &script);
        let env = ShellEnv::with_executables(
            temp.path().as_os_str().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(fake_git),
                gh: None,
                paradev: None,
            },
        );
        let runner = Arc::new(ProcessRunner::new(Arc::new(env)));
        let cancel = Arc::new(ProcessCancelToken::new());

        let runner_clone = Arc::clone(&runner);
        let cancel_clone = Arc::clone(&cancel);
        let dir = temp.path().to_path_buf();
        let handle = std::thread::spawn(move || {
            runner_clone.run_git_cancellable(&dir, GitRunMode::Mutation, ["fetch"], &cancel_clone)
        });

        let deadline = Instant::now() + Duration::from_secs(5);
        while !started_marker.exists() || !pid_file.exists() {
            assert!(
                Instant::now() < deadline,
                "descendant did not start in time"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        let descendant_pid: i32 = fs::read_to_string(&pid_file)
            .expect("read pid file")
            .trim()
            .parse()
            .expect("parse descendant pid");
        let pid = Pid::from_raw(descendant_pid).expect("valid pid");

        cancel.cancel();
        let outcome = handle.join().expect("join runner thread");
        assert!(matches!(outcome, CancellableGitOutcome::Cancelled));
        assert!(
            test_kill_process_group(pid).is_err()
                && rustix::process::test_kill_process(pid).is_err(),
            "stubborn descendant PID {descendant_pid} must be terminated before returning Cancelled"
        );
    }
}
