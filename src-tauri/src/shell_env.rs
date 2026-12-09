use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::ffi::OsStringExt;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rustix::fs::{OFlags, fcntl_getfl, fcntl_setfl};
use rustix::process::{Pid, Signal, kill_process_group};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

const DEFAULT_SHELL: &str = "/bin/zsh";
const LOG_FILE_NAME: &str = "canopy.log";
const MAX_PROBE_WINDOW_BYTES: usize = 128 * 1024;
const MAX_PROBE_PATH_BYTES: usize = 2 * 1024 * 1024;
const MAX_CHUNKS_PER_POLL: usize = 8;
const POST_EXIT_DRAIN_CAP: Duration = Duration::from_millis(50);
const PATH_START_MARKER: &[u8] = b"\0__CANOPY_PATH_START__\0";
const PATH_END_MARKER: &[u8] = b"\0";
const SHELL_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const GIT_VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(10);

/// Origin of the `PATH` used to locate external CLI executables.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PathSource {
    LoginShell,
    InheritedFallback,
}

/// External CLI tools invoked by Canopy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ExecutableKind {
    Git,
    Gh,
    Paradev,
}

impl ExecutableKind {
    pub(crate) const fn binary_name(self) -> &'static str {
        match self {
            Self::Git => "git",
            Self::Gh => "gh",
            Self::Paradev => "paradev",
        }
    }
}

/// Concrete paths to external executables, injectable for tests.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ResolvedExecutables {
    pub(crate) git: Option<PathBuf>,
    pub(crate) gh: Option<PathBuf>,
    pub(crate) paradev: Option<PathBuf>,
}

/// Resolved executable paths exposed to the frontend over IPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExecutablesInfo {
    pub git: Option<String>,
    pub gh: Option<String>,
    pub paradev: Option<String>,
    pub path_source: PathSource,
}

/// Startup environment holding the resolved `PATH` and executable locations.
#[derive(Debug, Clone)]
pub(crate) struct ShellEnv {
    path: OsString,
    path_source: PathSource,
    executables: ResolvedExecutables,
}

impl ShellEnv {
    /// Reads the user's login-shell `PATH` once at startup, falling back to the
    /// inherited `PATH` if the login shell fails or times out.
    pub(crate) fn detect() -> Self {
        let shell = std::env::var_os("SHELL")
            .filter(|value| !value.is_empty())
            .map_or_else(|| PathBuf::from(DEFAULT_SHELL), PathBuf::from);
        let inherited_path = std::env::var_os("PATH");
        Self::detect_with_shell(&shell, inherited_path, SHELL_PROBE_TIMEOUT)
    }

    pub(crate) fn detect_with_shell(
        shell: &Path,
        inherited_path: Option<OsString>,
        timeout: Duration,
    ) -> Self {
        if let Some(login_path) = probe_login_shell_path(shell, timeout) {
            let (env, env_too_large) =
                Self::resolve_with_source(login_path, PathSource::LoginShell);
            let spawnable = !env_too_large
                && (env.executable(ExecutableKind::Git).is_some()
                    || can_spawn_with_path(shell, env.path()));
            if spawnable {
                return env;
            }
        }

        let fallback = inherited_path.unwrap_or_default();
        Self::from_path(fallback, PathSource::InheritedFallback)
    }

    pub(crate) fn from_path(path: OsString, path_source: PathSource) -> Self {
        Self::resolve_with_source(path, path_source).0
    }

    fn resolve_with_source(path: OsString, path_source: PathSource) -> (Self, bool) {
        let (git, env_too_large) = resolve_git(&path);
        let executables = ResolvedExecutables {
            git,
            gh: resolve_binary(&path, ExecutableKind::Gh.binary_name()),
            paradev: resolve_binary(&path, ExecutableKind::Paradev.binary_name()),
        };
        (
            Self {
                path,
                path_source,
                executables,
            },
            env_too_large,
        )
    }

    #[cfg(test)]
    pub(crate) fn with_executables(
        path: OsString,
        path_source: PathSource,
        executables: ResolvedExecutables,
    ) -> Self {
        Self {
            path,
            path_source,
            executables,
        }
    }

    pub(crate) fn path(&self) -> &OsStr {
        &self.path
    }

    pub(crate) const fn path_source(&self) -> PathSource {
        self.path_source
    }

    pub(crate) fn executable(&self, kind: ExecutableKind) -> Option<&Path> {
        match kind {
            ExecutableKind::Git => self.executables.git.as_deref(),
            ExecutableKind::Gh => self.executables.gh.as_deref(),
            ExecutableKind::Paradev => self.executables.paradev.as_deref(),
        }
    }

    pub(crate) fn info(&self) -> ExecutablesInfo {
        ExecutablesInfo {
            git: self
                .executables
                .git
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            gh: self
                .executables
                .gh
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            paradev: self
                .executables
                .paradev
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            path_source: self.path_source,
        }
    }
}

/// Appends the startup executable resolution summary to `canopy.log`.
pub(crate) fn write_startup_log(log_dir: &Path, info: &ExecutablesInfo) {
    if fs::create_dir_all(log_dir).is_err() {
        return;
    }
    let log_path = log_dir.join(LOG_FILE_NAME);
    let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) else {
        return;
    };
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs());
    let source = match info.path_source {
        PathSource::LoginShell => "loginShell",
        PathSource::InheritedFallback => "inheritedFallback",
    };
    let git = info.git.as_deref().unwrap_or("<missing>");
    let gh = info.gh.as_deref().unwrap_or("<missing>");
    let paradev = info.paradev.as_deref().unwrap_or("<missing>");
    let _ = writeln!(
        file,
        "[{timestamp}] startup executables source={source} git={git} gh={gh} paradev={paradev}"
    );
}

fn probe_login_shell_path(shell: &Path, timeout: Duration) -> Option<OsString> {
    let is_fish = shell
        .file_name()
        .and_then(OsStr::to_str)
        .is_some_and(|name| name == "fish");
    let script = if is_fish {
        "printf '\\0__CANOPY_PATH_START__\\0%s\\0' (string join : $PATH)"
    } else {
        "printf '\\0__CANOPY_PATH_START__\\0%s\\0' \"$PATH\""
    };

    // Interactive login shells read `.zshrc`/`.bashrc`, which is where Homebrew
    // and user shims (e.g., `~/.paradev/bin`) are commonly added on macOS.
    // Skip process-group isolation for the interactive probe when a controlling
    // terminal is present so Bash does not stop itself on SIGTTIN without
    // `setsid` (`unsafe` is forbidden). Fall back to non-interactive login shell.
    let isolate_interactive = !has_controlling_terminal();
    run_shell_probe(
        shell,
        &["-l", "-i", "-c", script],
        timeout,
        isolate_interactive,
    )
    .or_else(|| run_shell_probe(shell, &["-l", "-c", script], timeout, true))
}

fn has_controlling_terminal() -> bool {
    std::fs::File::open("/dev/tty").is_ok()
}

fn run_shell_probe(
    shell: &Path,
    args: &[&str],
    timeout: Duration,
    isolate_process_group: bool,
) -> Option<OsString> {
    let mut command = Command::new(shell);
    command.args(args);
    run_command_with_timeout(&mut command, timeout, true, isolate_process_group)
        .filter(|(_, exited_ok)| *exited_ok)
        .and_then(|(marked_path, _)| marked_path)
}

fn extract_marked_path_frame(stdout: &[u8]) -> Option<(Vec<u8>, usize)> {
    let start_idx = stdout
        .windows(PATH_START_MARKER.len())
        .rposition(|window| window == PATH_START_MARKER)?;
    let value_start = start_idx + PATH_START_MARKER.len();
    let tail = stdout.get(value_start..)?;
    let end_rel = tail
        .windows(PATH_END_MARKER.len())
        .position(|window| window == PATH_END_MARKER)?;
    let frame_end = value_start + end_rel + PATH_END_MARKER.len();
    let raw_path = tail.get(..end_rel)?;
    if raw_path.is_empty() {
        return Some((Vec::new(), frame_end));
    }
    Some((raw_path.to_vec(), frame_end))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GitValidation {
    Valid,
    Invalid,
    EnvTooLarge,
}

fn resolve_git(path_env: &OsStr) -> (Option<PathBuf>, bool) {
    let mut saw_env_too_large = false;
    let mut seen_candidates = HashSet::new();
    for dir in std::env::split_paths(path_env) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = absolutize_path(dir.join(ExecutableKind::Git.binary_name()));
        if !seen_candidates.insert(candidate.clone()) || !is_executable_file(&candidate) {
            continue;
        }
        match validate_git_binary(&candidate, path_env) {
            GitValidation::Valid => return (Some(candidate), false),
            GitValidation::EnvTooLarge => saw_env_too_large = true,
            GitValidation::Invalid => {}
        }
    }
    (None, saw_env_too_large)
}

fn can_spawn_with_path(shell: &Path, path_env: &OsStr) -> bool {
    let probe_bin = if Path::new("/usr/bin/true").exists() {
        Path::new("/usr/bin/true")
    } else if Path::new("/bin/true").exists() {
        Path::new("/bin/true")
    } else {
        shell
    };
    !matches!(
        Command::new(probe_bin)
            .env("PATH", path_env)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status(),
        Err(error) if error.kind() == io::ErrorKind::ArgumentListTooLong
    )
}

fn resolve_binary(path_env: &OsStr, binary_name: &str) -> Option<PathBuf> {
    for dir in std::env::split_paths(path_env) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = absolutize_path(dir.join(binary_name));
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn absolutize_path(path: PathBuf) -> PathBuf {
    if path.is_absolute() {
        return path;
    }
    std::path::absolute(&path).unwrap_or(path)
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    metadata.is_file() && (metadata.permissions().mode() & 0o111) != 0
}

fn validate_git_binary(candidate: &Path, path_env: &OsStr) -> GitValidation {
    let mut command = Command::new(candidate);
    command
        .arg("--version")
        .env("PATH", path_env)
        .env("GIT_TERMINAL_PROMPT", "0");

    match run_command_with_timeout_raw(&mut command, GIT_VERSION_TIMEOUT, false, true) {
        CommandTimeoutOutcome::Exited {
            exited_ok: true, ..
        } => GitValidation::Valid,
        CommandTimeoutOutcome::SpawnFailed(io::ErrorKind::ArgumentListTooLong) => {
            GitValidation::EnvTooLarge
        }
        CommandTimeoutOutcome::Exited {
            exited_ok: false, ..
        }
        | CommandTimeoutOutcome::SpawnFailed(_)
        | CommandTimeoutOutcome::TimedOut => GitValidation::Invalid,
    }
}

fn set_nonblocking<Fd: std::os::fd::AsFd>(fd: &Fd) {
    if let Ok(flags) = fcntl_getfl(fd) {
        let _ = fcntl_setfl(fd, flags | OFlags::NONBLOCK);
    }
}

enum CommandTimeoutOutcome {
    Exited {
        marked_path: Option<OsString>,
        exited_ok: bool,
    },
    SpawnFailed(io::ErrorKind),
    TimedOut,
}

#[derive(Default)]
struct ProbeStdoutCollector {
    capture_markers: bool,
    window: Vec<u8>,
    latest_start: Option<usize>,
    last_captured: Option<Vec<u8>>,
}

impl ProbeStdoutCollector {
    fn new(capture_markers: bool) -> Self {
        Self {
            capture_markers,
            window: Vec::new(),
            latest_start: None,
            last_captured: None,
        }
    }

    fn push(&mut self, bytes: &[u8]) {
        if !self.capture_markers {
            return;
        }
        let prev_len = self.window.len();
        self.window.extend_from_slice(bytes);

        let start_scan_from = prev_len.saturating_sub(PATH_START_MARKER.len().saturating_sub(1));
        if let Some(rel) = self.window[start_scan_from..]
            .windows(PATH_START_MARKER.len())
            .rposition(|window| window == PATH_START_MARKER)
        {
            self.latest_start = Some(start_scan_from + rel);
        }

        let end_scan_from = prev_len.saturating_sub(PATH_END_MARKER.len().saturating_sub(1));
        let found_end = self.window[end_scan_from..]
            .windows(PATH_END_MARKER.len())
            .any(|window| window == PATH_END_MARKER);

        if found_end || self.window.len() > MAX_PROBE_WINDOW_BYTES {
            self.compact(found_end);
        }
    }

    fn compact(&mut self, check_frame: bool) {
        if check_frame && let Some((found, frame_end)) = extract_marked_path_frame(&self.window) {
            self.last_captured = (!found.is_empty()).then_some(found);
            self.drain_prefix(frame_end);
        }
        if self.window.len() <= MAX_PROBE_WINDOW_BYTES {
            return;
        }
        let retain_from = self
            .latest_start
            .filter(|idx| self.window.len().saturating_sub(*idx) <= MAX_PROBE_PATH_BYTES)
            .unwrap_or_else(|| {
                self.window
                    .len()
                    .saturating_sub(PATH_START_MARKER.len().saturating_sub(1))
            });
        self.drain_prefix(retain_from);
    }

    fn drain_prefix(&mut self, count: usize) {
        if count == 0 {
            return;
        }
        self.window.drain(..count);
        self.latest_start = self.latest_start.and_then(|idx| idx.checked_sub(count));
    }

    fn finish(mut self) -> Option<OsString> {
        if !self.capture_markers {
            return None;
        }
        if let Some((found, _)) = extract_marked_path_frame(&self.window) {
            return (!found.is_empty()).then(|| OsString::from_vec(found));
        }
        self.last_captured
            .take()
            .filter(|bytes| !bytes.is_empty())
            .map(OsString::from_vec)
    }
}

fn drain_nonblocking<R: Read>(
    reader: &mut Option<R>,
    collector: Option<&mut ProbeStdoutCollector>,
    deadline: Instant,
) -> bool {
    let Some(stream) = reader.as_mut() else {
        return false;
    };
    let mut chunk = [0_u8; 4096];
    let mut out = collector;
    let mut made_progress = false;
    for _ in 0..MAX_CHUNKS_PER_POLL {
        if Instant::now() >= deadline {
            break;
        }
        match stream.read(&mut chunk) {
            Ok(0) => {
                *reader = None;
                made_progress = true;
                break;
            }
            Ok(count) => {
                made_progress = true;
                if let Some(buffer) = out.as_deref_mut() {
                    buffer.push(&chunk[..count]);
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => {
                *reader = None;
                break;
            }
        }
    }
    made_progress
}

fn run_command_with_timeout(
    command: &mut Command,
    timeout: Duration,
    capture_markers: bool,
    isolate_process_group: bool,
) -> Option<(Option<OsString>, bool)> {
    match run_command_with_timeout_raw(command, timeout, capture_markers, isolate_process_group) {
        CommandTimeoutOutcome::Exited {
            marked_path,
            exited_ok,
        } => Some((marked_path, exited_ok)),
        CommandTimeoutOutcome::SpawnFailed(_) | CommandTimeoutOutcome::TimedOut => None,
    }
}

fn run_command_with_timeout_raw(
    command: &mut Command,
    timeout: Duration,
    capture_markers: bool,
    isolate_process_group: bool,
) -> CommandTimeoutOutcome {
    if isolate_process_group {
        command.process_group(0);
    }
    let mut child = match command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => return CommandTimeoutOutcome::SpawnFailed(error.kind()),
    };

    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    if let Some(pipe) = stdout_pipe.as_ref() {
        set_nonblocking(pipe);
    }
    if let Some(pipe) = stderr_pipe.as_ref() {
        set_nonblocking(pipe);
    }

    let mut collector = ProbeStdoutCollector::new(capture_markers);
    let deadline = Instant::now() + timeout;
    let exit_status = loop {
        let stdout_progress = drain_nonblocking(&mut stdout_pipe, Some(&mut collector), deadline);
        let stderr_progress = drain_nonblocking(&mut stderr_pipe, None, deadline);

        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    terminate_probe_process(&mut child, isolate_process_group);
                    break None;
                }
                if !stdout_progress && !stderr_progress {
                    thread::sleep(POLL_INTERVAL);
                }
            }
            Err(_) => {
                terminate_probe_process(&mut child, isolate_process_group);
                break None;
            }
        }
    };

    let Some(exit_status) = exit_status else {
        return CommandTimeoutOutcome::TimedOut;
    };

    // Drain any buffered bytes left after a successful exit using a short,
    // bounded budget so nonblocking reads complete even near the poll deadline.
    let final_deadline = Instant::now() + POST_EXIT_DRAIN_CAP;
    while Instant::now() < final_deadline && (stdout_pipe.is_some() || stderr_pipe.is_some()) {
        let stdout_progress =
            drain_nonblocking(&mut stdout_pipe, Some(&mut collector), final_deadline);
        let stderr_progress = drain_nonblocking(&mut stderr_pipe, None, final_deadline);
        if !stdout_progress && !stderr_progress {
            break;
        }
    }

    CommandTimeoutOutcome::Exited {
        marked_path: collector.finish(),
        exited_ok: exit_status.success(),
    }
}

fn terminate_probe_process(child: &mut Child, isolate_process_group: bool) {
    if isolate_process_group
        && let Ok(raw_pid) = i32::try_from(child.id())
        && let Some(pid) = Pid::from_raw(raw_pid)
    {
        let _ = kill_process_group(pid, Signal::KILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use tempfile::TempDir;

    fn write_executable(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        let mut file = File::create(&path).expect("create fake executable");
        file.write_all(body.as_bytes())
            .expect("write fake executable");
        let mut perms = fs::metadata(&path)
            .expect("stat fake executable")
            .permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).expect("chmod fake executable");
        path
    }

    #[test]
    fn detects_path_from_fake_login_shell_with_banner_noise() {
        let temp = TempDir::new().expect("create temp dir");
        let bin_dir = temp.path().join("bin");
        fs::create_dir_all(&bin_dir).expect("create bin dir");

        let fake_git = write_executable(&bin_dir, "git", "#!/bin/sh\nexit 0\n");
        let fake_gh = write_executable(&bin_dir, "gh", "#!/bin/sh\nexit 0\n");
        let fake_paradev = write_executable(&bin_dir, "paradev", "#!/bin/sh\nexit 0\n");

        let args_log = temp.path().join("shell-args.log");
        let shell_script = format!(
            "#!/bin/sh
printf '%s\\n' \"$*\" >> \"{log}\"
printf 'banner noise before\\n'
PATH=\"{bin}\"
while [ \"$#\" -gt 0 ]; do
  if [ \"$1\" = \"-c\" ]; then
    shift
    eval \"$1\"
    break
  fi
  shift
done
printf '\\nbanner noise after\\n'
",
            log = args_log.display(),
            bin = bin_dir.display()
        );
        let fake_shell = write_executable(temp.path(), "fake-shell", &shell_script);

        let env = ShellEnv::detect_with_shell(
            &fake_shell,
            Some(OsString::from("/usr/bin")),
            Duration::from_secs(2),
        );

        let logged_args = fs::read_to_string(&args_log).expect("read shell args log");
        assert_eq!(logged_args.lines().count(), 1);
        assert!(logged_args.starts_with("-l -i -c "));
        assert_eq!(env.path_source(), PathSource::LoginShell);
        assert_eq!(env.path(), bin_dir.as_os_str());
        assert_eq!(
            env.executable(ExecutableKind::Git),
            Some(fake_git.as_path())
        );
        assert_eq!(env.executable(ExecutableKind::Gh), Some(fake_gh.as_path()));
        assert_eq!(
            env.executable(ExecutableKind::Paradev),
            Some(fake_paradev.as_path())
        );
    }

    #[test]
    fn falls_back_from_interactive_to_non_interactive_login_shell() {
        let temp = TempDir::new().expect("create temp dir");
        let bin_dir = temp.path().join("bin");
        fs::create_dir_all(&bin_dir).expect("create bin dir");
        let fake_git = write_executable(&bin_dir, "git", "#!/bin/sh\nexit 0\n");

        let shell_script = format!(
            "#!/bin/sh
for arg in \"$@\"; do
  if [ \"$arg\" = \"-i\" ]; then
    exit 1
  fi
done
PATH=\"{bin}\"
while [ \"$#\" -gt 0 ]; do
  if [ \"$1\" = \"-c\" ]; then
    shift
    eval \"$1\"
    break
  fi
  shift
done
",
            bin = bin_dir.display()
        );
        let fake_shell = write_executable(temp.path(), "fake-shell", &shell_script);

        let env = ShellEnv::detect_with_shell(
            &fake_shell,
            Some(OsString::from("/usr/bin")),
            Duration::from_secs(2),
        );

        assert_eq!(env.path_source(), PathSource::LoginShell);
        assert_eq!(
            env.executable(ExecutableKind::Git),
            Some(fake_git.as_path())
        );
    }

    #[test]
    fn falls_back_to_inherited_path_when_shell_fails_or_is_missing() {
        let temp = TempDir::new().expect("create temp dir");
        let fallback_bin = temp.path().join("fallback-bin");
        fs::create_dir_all(&fallback_bin).expect("create fallback bin dir");
        let fake_git = write_executable(&fallback_bin, "git", "#!/bin/sh\nexit 0\n");

        let failing_shell = write_executable(temp.path(), "failing-shell", "#!/bin/sh\nexit 1\n");
        let env = ShellEnv::detect_with_shell(
            &failing_shell,
            Some(fallback_bin.as_os_str().to_os_string()),
            Duration::from_secs(2),
        );

        assert_eq!(env.path_source(), PathSource::InheritedFallback);
        assert_eq!(
            env.executable(ExecutableKind::Git),
            Some(fake_git.as_path())
        );
        assert_eq!(env.executable(ExecutableKind::Gh), None);

        let missing_shell = temp.path().join("does-not-exist");
        let env_missing = ShellEnv::detect_with_shell(
            &missing_shell,
            Some(fallback_bin.as_os_str().to_os_string()),
            Duration::from_secs(2),
        );
        assert_eq!(env_missing.path_source(), PathSource::InheritedFallback);
        assert_eq!(
            env_missing.executable(ExecutableKind::Git),
            Some(fake_git.as_path())
        );
    }

    #[test]
    fn falls_back_when_login_shell_times_out() {
        let temp = TempDir::new().expect("create temp dir");
        let fallback_bin = temp.path().join("fallback-bin");
        fs::create_dir_all(&fallback_bin).expect("create fallback bin dir");
        let fake_git = write_executable(&fallback_bin, "git", "#!/bin/sh\nexit 0\n");

        let hanging_shell = write_executable(temp.path(), "hanging-shell", "#!/bin/sh\nsleep 5\n");
        let started = Instant::now();
        let env = ShellEnv::detect_with_shell(
            &hanging_shell,
            Some(fallback_bin.as_os_str().to_os_string()),
            Duration::from_millis(80),
        );

        assert!(
            started.elapsed() < Duration::from_secs(2),
            "probe timeout should not block on descendant pipes (elapsed: {:?})",
            started.elapsed()
        );
        assert_eq!(env.path_source(), PathSource::InheritedFallback);
        assert_eq!(
            env.executable(ExecutableKind::Git),
            Some(fake_git.as_path())
        );
    }

    #[test]
    fn terminates_foreground_children_on_probe_timeout() {
        use rustix::io::Errno;
        use rustix::process::test_kill_process;

        let temp = TempDir::new().expect("create temp dir");
        let pid_file = temp.path().join("child.pid");

        let hanging_shell = write_executable(
            temp.path(),
            "hanging-child-shell",
            &format!(
                "#!/bin/sh\n/bin/sh -c 'printf \"%s\\n\" \"$$\" > \"{}\"; exec /bin/sleep 30'\n",
                pid_file.display()
            ),
        );

        let outcome = run_shell_probe(
            &hanging_shell,
            &["-l", "-c", "true"],
            Duration::from_millis(200),
            true,
        );
        assert_eq!(outcome, None);

        let pid_text = fs::read_to_string(&pid_file).expect("child sleep should write pid file");
        let raw_pid: i32 = pid_text.trim().parse().expect("parse child sleep pid");
        let sleep_pid = Pid::from_raw(raw_pid).expect("positive child pid");

        let wait_deadline = Instant::now() + Duration::from_secs(1);
        let child_exited = loop {
            match test_kill_process(sleep_pid) {
                Err(Errno::SRCH) => break true,
                Ok(()) if Instant::now() < wait_deadline => {
                    thread::sleep(Duration::from_millis(10));
                }
                Ok(()) | Err(_) => break false,
            }
        };
        assert!(
            child_exited,
            "foreground child process {raw_pid} survived probe timeout"
        );
    }

    #[test]
    fn preserves_marker_text_inside_path_directory_name() {
        let temp = TempDir::new().expect("create temp dir");
        let bin_dir = temp
            .path()
            .join("bin__CANOPY_PATH_START____CANOPY_PATH_END__tools");
        fs::create_dir_all(&bin_dir).expect("create marker-named dir");
        let fake_git = write_executable(&bin_dir, "git", "#!/bin/sh\nexit 0\n");

        let shell_script = format!(
            "#!/bin/sh
printf 'banner __CANOPY_PATH_START__ noise\\n'
PATH=\"{bin}\"
while [ \"$#\" -gt 0 ]; do
  if [ \"$1\" = \"-c\" ]; then
    shift
    eval \"$1\"
    break
  fi
  shift
done
printf 'trailing noise\\n'
",
            bin = bin_dir.display()
        );
        let fake_shell = write_executable(temp.path(), "fake-shell", &shell_script);

        let env = ShellEnv::detect_with_shell(
            &fake_shell,
            Some(OsString::from("/usr/bin")),
            Duration::from_secs(2),
        );

        assert_eq!(env.path_source(), PathSource::LoginShell);
        assert_eq!(env.path(), bin_dir.as_os_str());
        assert_eq!(
            env.executable(ExecutableKind::Git),
            Some(fake_git.as_path())
        );
    }

    #[test]
    fn preserves_path_markers_beyond_stdout_window_cap() {
        let mut collector = ProbeStdoutCollector::new(true);
        let noise = vec![b'x'; 200 * 1024];
        collector.push(&noise);
        collector.push(PATH_START_MARKER);
        let large_path = vec![b'a'; 150 * 1024];
        collector.push(&large_path);
        collector.push(PATH_END_MARKER);
        collector.push(&noise);
        // Completed frame is drained immediately so trailing noise stays bounded.
        assert!(collector.window.len() <= MAX_PROBE_WINDOW_BYTES);
        let expected = String::from_utf8(large_path).expect("ascii");
        assert_eq!(collector.finish(), Some(OsString::from(expected)));
    }

    #[test]
    fn retains_newest_start_marker_across_stray_banner_marker() {
        let mut collector = ProbeStdoutCollector::new(true);
        let path = "/somewhere/bin:".repeat(15_000);
        let mut stream = PATH_START_MARKER.to_vec();
        stream.resize(1856 * 1024, b'x');
        stream.extend_from_slice(PATH_START_MARKER);
        stream.extend_from_slice(path.as_bytes());
        stream.extend_from_slice(PATH_END_MARKER);

        for chunk in stream.chunks(4096) {
            collector.push(chunk);
        }
        assert_eq!(collector.finish(), Some(OsString::from(path)));
    }

    #[test]
    fn clears_stale_capture_when_later_frame_is_empty() {
        let mut collector = ProbeStdoutCollector::new(true);
        collector.push(PATH_START_MARKER);
        collector.push(b"/opt/stale/bin");
        collector.push(PATH_END_MARKER);
        collector.push(PATH_START_MARKER);
        collector.push(PATH_END_MARKER);
        assert_eq!(collector.finish(), None);
    }

    #[test]
    fn falls_back_when_login_shell_path_triggers_e2big() {
        let temp = TempDir::new().expect("temp dir");
        let fallback_bin = temp.path().join("fallback-bin");
        let huge_bin = temp.path().join("huge-bin");
        fs::create_dir_all(&fallback_bin).expect("create fallback bin");
        fs::create_dir_all(&huge_bin).expect("create huge bin");
        let fallback_git = write_executable(&fallback_bin, "git", "#!/bin/sh\nexit 0\n");
        let _huge_git = write_executable(&huge_bin, "git", "#!/bin/sh\nexit 0\n");

        // Build a shell that returns a >1 MiB PATH so spawning git with it hits E2BIG.
        let padding_segment = format!("{}/pad", temp.path().display());
        let pad_count = (1_100_000 / padding_segment.len()) + 1;
        let padding = std::iter::repeat_n(padding_segment.as_str(), pad_count)
            .collect::<Vec<_>>()
            .join(":");
        let path_file = temp.path().join("huge-path.txt");
        fs::write(&path_file, format!("{}:{padding}", huge_bin.display()))
            .expect("write huge path");

        let probe_count_file = temp.path().join("probe-count");
        let shell_script = format!(
            "#!/bin/sh\nprintf '1\\n' >> \"{}\"\nprintf '\\0__CANOPY_PATH_START__\\0'\n/bin/cat \"{}\"\nprintf '\\0'\n",
            probe_count_file.display(),
            path_file.display()
        );
        let fake_shell = write_executable(temp.path(), "huge-shell", &shell_script);

        let started = Instant::now();
        let env = ShellEnv::detect_with_shell(
            &fake_shell,
            Some(fallback_bin.as_os_str().to_os_string()),
            Duration::from_secs(5),
        );

        assert!(
            started.elapsed() < Duration::from_secs(1),
            "large PATH capture + E2BIG fallback took too long: {:?}",
            started.elapsed()
        );
        assert_eq!(
            fs::read_to_string(&probe_count_file)
                .expect("read probe count")
                .lines()
                .count(),
            1,
            "interactive login shell should succeed in returning the frame without falling back to second shell probe"
        );
        assert_eq!(env.path_source(), PathSource::InheritedFallback);
        assert_eq!(
            env.executable(ExecutableKind::Git),
            Some(fallback_git.as_path())
        );

        // Even without any git binary on the oversized PATH, E2BIG still triggers fallback.
        let no_git_dir = temp.path().join("no-git-bin");
        fs::create_dir_all(&no_git_dir).expect("create no-git dir");
        fs::write(&path_file, format!("{}:{padding}", no_git_dir.display()))
            .expect("write no-git huge path");
        let env_no_git = ShellEnv::detect_with_shell(
            &fake_shell,
            Some(fallback_bin.as_os_str().to_os_string()),
            Duration::from_secs(5),
        );
        assert_eq!(env_no_git.path_source(), PathSource::InheritedFallback);
        assert_eq!(
            env_no_git.executable(ExecutableKind::Git),
            Some(fallback_git.as_path())
        );
    }

    #[test]
    fn enforces_deadline_on_continuous_probe_output() {
        let temp = TempDir::new().expect("temp dir");
        let noisy_shell = write_executable(
            temp.path(),
            "noisy-shell",
            "#!/bin/sh\nwhile true; do printf 'spamming stdout line\\n'; done\n",
        );
        let started = Instant::now();
        let env = ShellEnv::detect_with_shell(
            &noisy_shell,
            Some(OsString::from("/usr/bin")),
            Duration::from_millis(80),
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "continuous output should still respect probe timeout (elapsed: {:?})",
            started.elapsed()
        );
        assert_eq!(env.path_source(), PathSource::InheritedFallback);
    }

    #[test]
    fn resolves_relative_path_entries_to_absolute_executables() {
        let rel = PathBuf::from("target");
        let resolved = absolutize_path(rel);
        assert!(resolved.is_absolute());
    }

    #[test]
    fn skips_git_shim_whose_version_check_exits_nonzero() {
        let temp = TempDir::new().expect("create temp dir");
        let shim_dir = temp.path().join("shim");
        let real_dir = temp.path().join("real");
        fs::create_dir_all(&shim_dir).expect("create shim dir");
        fs::create_dir_all(&real_dir).expect("create real dir");

        write_executable(&shim_dir, "git", "#!/bin/sh\nexit 1\n");
        let real_git = write_executable(&real_dir, "git", "#!/bin/sh\nexit 0\n");

        let joined_only_shim = std::env::join_paths([&shim_dir]).expect("join shim path");
        let env_only_shim = ShellEnv::from_path(joined_only_shim, PathSource::LoginShell);
        assert_eq!(env_only_shim.executable(ExecutableKind::Git), None);

        let joined_both = std::env::join_paths([&shim_dir, &real_dir]).expect("join paths");
        let env_both = ShellEnv::from_path(joined_both, PathSource::LoginShell);
        assert_eq!(
            env_both.executable(ExecutableKind::Git),
            Some(real_git.as_path())
        );
    }

    #[test]
    fn writes_startup_log_entry() {
        let temp = TempDir::new().expect("create temp dir");
        let info = ExecutablesInfo {
            git: Some("/opt/homebrew/bin/git".to_owned()),
            gh: Some("/opt/homebrew/bin/gh".to_owned()),
            paradev: None,
            path_source: PathSource::LoginShell,
        };

        write_startup_log(temp.path(), &info);
        let content =
            fs::read_to_string(temp.path().join(LOG_FILE_NAME)).expect("read startup log");
        assert!(content.contains("source=loginShell"));
        assert!(content.contains("git=/opt/homebrew/bin/git"));
        assert!(content.contains("gh=/opt/homebrew/bin/gh"));
        assert!(content.contains("paradev=<missing>"));
    }
}
