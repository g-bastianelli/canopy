use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use notify::event::{CreateKind, MetadataKind, ModifyKind, RemoveKind};
use notify::{Config, Event, EventKind, EventKindMask, PathOp, RecommendedWatcher, Watcher};

use crate::git::error::CommandError;
use crate::git::runner::{GitRunMode, ProcessRunner};
use crate::repositories::events::{RepositoryChangedEvent, RepositoryEventSink};
use crate::repositories::registry::RepositoryId;

pub(crate) const DEFAULT_DEBOUNCE_WINDOW: Duration = Duration::from_millis(150);
const WORKING_COPY_BATCH_WINDOW: Duration = Duration::from_millis(40);
const WORKING_COPY_BATCH_LIMIT: usize = 256;
const MAX_KNOWN_DIRS: usize = 4096;
const MAX_CHECK_IGNORE_FALLBACK_CALLS: usize = 16;

/// Canonical filesystem roots for a repository working copy and its Git
/// metadata directories.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WatchPaths {
    pub(crate) working_copy: PathBuf,
    pub(crate) git_dir: PathBuf,
    pub(crate) common_git_dir: PathBuf,
}

impl WatchPaths {
    /// Returns the minimal set of recursive watch roots covering the working
    /// copy, its git directory, and the shared common git directory.
    pub(crate) fn deduplicate_watch_roots(&self) -> Vec<PathBuf> {
        let candidates = [&self.working_copy, &self.git_dir, &self.common_git_dir];
        let mut roots: Vec<PathBuf> = Vec::new();
        for candidate in candidates {
            if roots.iter().any(|existing| existing == candidate) {
                continue;
            }
            let covered_by_other = candidates
                .iter()
                .any(|other| *other != candidate && candidate.starts_with(other));
            if !covered_by_other {
                roots.push(candidate.clone());
            }
        }
        roots
    }
}

/// Resolves the canonical working copy, `git_dir`, and `common_git_dir` for
/// `working_copy` using `GIT_OPTIONAL_LOCKS=0`.
pub(crate) fn resolve_watch_paths(
    runner: &ProcessRunner,
    working_copy: &Path,
) -> Result<WatchPaths, CommandError> {
    let canonical_worktree = fs::canonicalize(working_copy).map_err(|error| {
        CommandError::not_a_repository(
            working_copy,
            format!(
                "Failed to canonicalize working copy `{}`: {error}",
                working_copy.display()
            ),
            None,
        )
    })?;

    let git_dir = resolve_git_path_dir(runner, &canonical_worktree, "--git-dir")?;
    let common_git_dir = resolve_git_path_dir(runner, &canonical_worktree, "--git-common-dir")?;

    Ok(WatchPaths {
        working_copy: canonical_worktree,
        git_dir,
        common_git_dir,
    })
}

fn resolve_git_path_dir(
    runner: &ProcessRunner,
    working_copy: &Path,
    flag: &str,
) -> Result<PathBuf, CommandError> {
    let output = runner.run_git(working_copy, GitRunMode::Read, ["rev-parse", flag])?;
    let trimmed = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
    if trimmed.is_empty() {
        return Err(CommandError::internal(format!(
            "Git returned an empty path for `rev-parse {flag}`."
        )));
    }
    let raw_path = Path::new(OsStr::from_bytes(trimmed));
    let resolved = if raw_path.is_absolute() {
        raw_path.to_path_buf()
    } else {
        working_copy.join(raw_path)
    };
    fs::canonicalize(&resolved).map_err(|error| {
        CommandError::internal(format!(
            "Failed to canonicalize `{}`: {error}",
            resolved.display()
        ))
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WorkingPathHint {
    Unknown,
    File,
    Dir,
}

impl WorkingPathHint {
    fn from_event_kind(kind: EventKind) -> Self {
        match kind {
            EventKind::Create(CreateKind::Folder) | EventKind::Remove(RemoveKind::Folder) => {
                Self::Dir
            }
            EventKind::Create(CreateKind::File)
            | EventKind::Remove(RemoveKind::File)
            | EventKind::Modify(ModifyKind::Data(_)) => Self::File,
            _ => Self::Unknown,
        }
    }

    fn merge(self, other: Self) -> Self {
        match (self, other) {
            (Self::Dir, _) | (_, Self::Dir) => Self::Dir,
            (Self::File, _) | (_, Self::File) => Self::File,
            (Self::Unknown, Self::Unknown) => Self::Unknown,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum PathClass {
    Ignore,
    GitState,
    WorkingCopy {
        rel_bytes: Vec<u8>,
        hint: WorkingPathHint,
    },
}

enum WatcherMessage {
    Notify(notify::Result<Event>),
    Stop,
}

/// Watches a repository's working copy, git directory, and common git
/// directory, emitting debounced `canopy://repository-changed` events while
/// filtering ignored paths and git lock files.
pub(crate) struct RepositoryWatcher {
    stopped: Arc<AtomicBool>,
    emit_lock: Arc<Mutex<()>>,
    tx: Sender<WatcherMessage>,
    watcher: Option<RecommendedWatcher>,
}

impl std::fmt::Debug for RepositoryWatcher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RepositoryWatcher").finish_non_exhaustive()
    }
}

impl RepositoryWatcher {
    pub(crate) fn start(
        repository_id: RepositoryId,
        paths: WatchPaths,
        runner: Arc<ProcessRunner>,
        event_sink: Arc<dyn RepositoryEventSink>,
        debounce_window: Duration,
    ) -> Result<Self, CommandError> {
        let (tx, rx) = mpsc::channel();
        let stopped = Arc::new(AtomicBool::new(false));
        let emit_lock = Arc::new(Mutex::new(()));
        let notify_tx = tx.clone();

        let config = Config::default().with_event_kinds(EventKindMask::CORE);
        let mut watcher = RecommendedWatcher::new(
            move |result| {
                let _ = notify_tx.send(WatcherMessage::Notify(result));
            },
            config,
        )
        .map_err(|error| {
            CommandError::internal(format!("Failed to start file watcher: {error}"))
        })?;

        let watch_roots = paths.deduplicate_watch_roots();
        register_watch_paths_with_retry(&mut watcher, &watch_roots)?;

        let worker_stopped = Arc::clone(&stopped);
        let worker_emit_lock = Arc::clone(&emit_lock);
        thread::Builder::new()
            .name(format!("canopy-watcher-{}", repository_id.as_str()))
            .spawn(move || {
                run_watcher_loop(
                    &rx,
                    &worker_stopped,
                    &worker_emit_lock,
                    &repository_id,
                    &paths,
                    &runner,
                    &*event_sink,
                    debounce_window,
                );
            })
            .map_err(|error| {
                CommandError::internal(format!("Failed to spawn file watcher thread: {error}"))
            })?;

        Ok(Self {
            stopped,
            emit_lock,
            tx,
            watcher: Some(watcher),
        })
    }
}

impl Drop for RepositoryWatcher {
    fn drop(&mut self) {
        // Signal stop and synchronize with only the final sink emit (not
        // `git check-ignore`) so no notification fires after tab close returns.
        self.stopped.store(true, Ordering::SeqCst);
        let _emit_guard = self
            .emit_lock
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        drop(self.watcher.take());
        let _ = self.tx.send(WatcherMessage::Stop);
    }
}

fn register_watch_paths_with_retry(
    watcher: &mut RecommendedWatcher,
    watch_roots: &[PathBuf],
) -> Result<(), CommandError> {
    const MAX_RETRIES: usize = 2;
    for attempt in 0..=MAX_RETRIES {
        let watch_ops: Vec<PathOp> = watch_roots
            .iter()
            .cloned()
            .map(PathOp::watch_recursive)
            .collect();
        match watcher.update_paths(watch_ops) {
            Ok(()) => return Ok(()),
            Err(error)
                if matches!(error.source.kind, notify::ErrorKind::WatchStartFailed)
                    && attempt < MAX_RETRIES =>
            {
                thread::sleep(Duration::from_millis(25 * (attempt as u64 + 1)));
            }
            Err(error) => {
                return Err(CommandError::internal(format!(
                    "Failed to register repository watch paths: {error}"
                )));
            }
        }
    }
    Ok(())
}

#[derive(Default)]
struct DebounceState {
    pending_relevant: bool,
    relevant_deadline: Option<Instant>,
    unchecked_working: BTreeMap<Vec<u8>, WorkingPathHint>,
    known_dirs: HashSet<Vec<u8>>,
    check_deadline: Option<Instant>,
}

impl DebounceState {
    fn next_deadline(&self) -> Option<Instant> {
        match (self.relevant_deadline, self.check_deadline) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    }

    fn record_known_dir(&mut self, dir: &[u8]) {
        if !dir.is_empty() && self.known_dirs.len() < MAX_KNOWN_DIRS {
            self.known_dirs.insert(dir.to_vec());
        }
    }

    fn record_strict_ancestors(&mut self, rel_bytes: &[u8]) {
        for (idx, &byte) in rel_bytes.iter().enumerate() {
            if byte == b'/' && idx > 0 {
                self.record_known_dir(&rel_bytes[..idx]);
            }
        }
    }

    fn ingest_event(
        &mut self,
        event: &Event,
        paths: &WatchPaths,
        now: Instant,
        debounce: Duration,
    ) {
        if !should_process_event_kind(event) {
            return;
        }
        if event.need_rescan() {
            self.mark_relevant(now, debounce);
            return;
        }
        for path in &event.paths {
            match classify_event_path(path, event.kind, paths) {
                PathClass::Ignore => {}
                PathClass::GitState => {
                    self.mark_relevant(now, debounce);
                }
                PathClass::WorkingCopy { rel_bytes, hint } => {
                    self.record_strict_ancestors(&rel_bytes);
                    match hint {
                        WorkingPathHint::Dir => self.record_known_dir(&rel_bytes),
                        WorkingPathHint::File => {
                            self.known_dirs.remove(&rel_bytes);
                        }
                        WorkingPathHint::Unknown => {}
                    }
                    self.unchecked_working
                        .entry(rel_bytes)
                        .and_modify(|existing| *existing = existing.merge(hint))
                        .or_insert(hint);
                    self.check_deadline
                        .get_or_insert(now + WORKING_COPY_BATCH_WINDOW);
                }
            }
        }
    }

    fn mark_relevant(&mut self, now: Instant, debounce: Duration) {
        self.pending_relevant = true;
        self.relevant_deadline = Some(now + debounce);
    }

    fn flush_working_copy(
        &mut self,
        paths: &WatchPaths,
        runner: &ProcessRunner,
        now: Instant,
        debounce: Duration,
    ) {
        self.check_deadline = None;
        if self.unchecked_working.is_empty() {
            return;
        }
        let batch = std::mem::take(&mut self.unchecked_working);
        let (has_changes, _) = has_non_ignored_working_paths_with_stats(
            runner,
            &paths.working_copy,
            &batch,
            &mut self.known_dirs,
        );
        if has_changes {
            self.mark_relevant(now, debounce);
        }
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal watcher loop takes explicit coordination primitives"
)]
fn run_watcher_loop(
    rx: &mpsc::Receiver<WatcherMessage>,
    stopped: &AtomicBool,
    emit_lock: &Mutex<()>,
    repository_id: &RepositoryId,
    paths: &WatchPaths,
    runner: &ProcessRunner,
    event_sink: &dyn RepositoryEventSink,
    debounce_window: Duration,
) {
    let mut state = DebounceState::default();

    while !stopped.load(Ordering::SeqCst) {
        let message = match state.next_deadline() {
            Some(deadline) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                match rx.recv_timeout(remaining) {
                    Ok(msg) => Some(msg),
                    Err(RecvTimeoutError::Timeout) => None,
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
            None => match rx.recv() {
                Ok(msg) => Some(msg),
                Err(_) => break,
            },
        };

        if stopped.load(Ordering::SeqCst) {
            break;
        }

        if let Some(first_msg) = message {
            if !handle_message(first_msg, &mut state, paths, debounce_window) {
                break;
            }
            let mut drained = 1usize;
            while drained < WORKING_COPY_BATCH_LIMIT
                && state.unchecked_working.len() < WORKING_COPY_BATCH_LIMIT
                && !stopped.load(Ordering::SeqCst)
            {
                let Ok(next_msg) = rx.try_recv() else {
                    break;
                };
                if !handle_message(next_msg, &mut state, paths, debounce_window) {
                    return;
                }
                drained += 1;
            }
        }

        let now = Instant::now();
        if state.unchecked_working.len() >= WORKING_COPY_BATCH_LIMIT
            || state.check_deadline.is_some_and(|deadline| now >= deadline)
        {
            state.flush_working_copy(paths, runner, now, debounce_window);
            if stopped.load(Ordering::SeqCst) {
                break;
            }
        }

        let now = Instant::now();
        if state.pending_relevant
            && state
                .relevant_deadline
                .is_some_and(|deadline| now >= deadline)
        {
            if !state.unchecked_working.is_empty() {
                state.flush_working_copy(paths, runner, now, debounce_window);
                if stopped.load(Ordering::SeqCst) {
                    break;
                }
                if state
                    .relevant_deadline
                    .is_some_and(|deadline| Instant::now() < deadline)
                {
                    continue;
                }
            }

            {
                let _emit_guard = emit_lock.lock().unwrap_or_else(PoisonError::into_inner);
                if stopped.load(Ordering::SeqCst) {
                    break;
                }
                event_sink.emit_repository_changed(&RepositoryChangedEvent {
                    repository_id: repository_id.clone(),
                });
            }
            state.pending_relevant = false;
            state.relevant_deadline = None;
        }
    }
}

fn handle_message(
    message: WatcherMessage,
    state: &mut DebounceState,
    paths: &WatchPaths,
    debounce_window: Duration,
) -> bool {
    match message {
        WatcherMessage::Stop => false,
        WatcherMessage::Notify(Ok(event)) => {
            state.ingest_event(&event, paths, Instant::now(), debounce_window);
            true
        }
        WatcherMessage::Notify(Err(_)) => true,
    }
}

fn should_process_event_kind(event: &Event) -> bool {
    if event.need_rescan() {
        return true;
    }
    !matches!(
        event.kind,
        EventKind::Access(_)
            | EventKind::Modify(ModifyKind::Metadata(MetadataKind::AccessTime))
            | EventKind::Other
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MatchedRoot {
    GitDir,
    CommonGitDir,
    WorkingCopy,
}

impl MatchedRoot {
    fn tie_break_rank(self) -> u8 {
        match self {
            Self::GitDir => 2,
            Self::CommonGitDir => 1,
            Self::WorkingCopy => 0,
        }
    }
}

fn classify_event_path(path: &Path, kind: EventKind, paths: &WatchPaths) -> PathClass {
    let candidates = [
        (MatchedRoot::GitDir, &paths.git_dir),
        (MatchedRoot::CommonGitDir, &paths.common_git_dir),
        (MatchedRoot::WorkingCopy, &paths.working_copy),
    ];

    // Pick the most specific (deepest) matching root so a worktree nested
    // inside a bare common git directory is classified as working copy first.
    let best = candidates
        .into_iter()
        .filter_map(|(root_kind, root)| {
            path.strip_prefix(root).ok().map(|rel| {
                (
                    root.components().count(),
                    root_kind.tie_break_rank(),
                    root_kind,
                    rel,
                )
            })
        })
        .max_by_key(|(depth, rank, _, _)| (*depth, *rank));

    let Some((_, _, root_kind, rel)) = best else {
        return PathClass::Ignore;
    };

    match root_kind {
        MatchedRoot::GitDir => {
            if is_root_replacement_event(rel, kind) || is_relevant_git_dir_path(rel) {
                PathClass::GitState
            } else {
                PathClass::Ignore
            }
        }
        MatchedRoot::CommonGitDir => {
            if is_root_replacement_event(rel, kind) || is_relevant_common_git_dir_path(rel) {
                PathClass::GitState
            } else {
                PathClass::Ignore
            }
        }
        MatchedRoot::WorkingCopy => {
            if rel.as_os_str().is_empty() {
                return PathClass::Ignore;
            }
            if matches!(
                rel.components().next(),
                Some(Component::Normal(first)) if first == OsStr::new(".git")
            ) {
                return PathClass::Ignore;
            }
            let raw_bytes = rel.as_os_str().as_bytes();
            let trimmed = raw_bytes.strip_suffix(b"/").unwrap_or(raw_bytes);
            PathClass::WorkingCopy {
                rel_bytes: trimmed.to_vec(),
                hint: WorkingPathHint::from_event_kind(kind),
            }
        }
    }
}

fn is_root_replacement_event(rel: &Path, kind: EventKind) -> bool {
    rel.as_os_str().is_empty()
        && matches!(
            kind,
            EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))
        )
}

fn has_lock_component(rel: &Path) -> bool {
    rel.components().any(|component| match component {
        Component::Normal(part) => part.as_bytes().ends_with(b".lock"),
        _ => false,
    })
}

fn is_relevant_git_dir_path(rel: &Path) -> bool {
    if rel.as_os_str().is_empty() || has_lock_component(rel) {
        return false;
    }

    let mut components = rel.components();
    let Some(Component::Normal(first)) = components.next() else {
        return false;
    };
    let rest: Vec<&OsStr> = components
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part),
            _ => None,
        })
        .collect();

    if rest.is_empty() {
        return matches!(
            first.as_bytes(),
            b"HEAD"
                | b"FETCH_HEAD"
                | b"ORIG_HEAD"
                | b"MERGE_HEAD"
                | b"REBASE_HEAD"
                | b"CHERRY_PICK_HEAD"
                | b"REVERT_HEAD"
                | b"BISECT_LOG"
                | b"index"
                | b"packed-refs"
                | b"config"
                | b"shallow"
                | b"sequencer"
        );
    }

    match first.as_bytes() {
        b"refs" | b"reftable" | b"rebase-merge" | b"rebase-apply" | b"sequencer" => true,
        b"logs" => rest == [OsStr::new("refs"), OsStr::new("stash")],
        b"worktrees" => is_relevant_worktree_subpath(&rest),
        _ => false,
    }
}

fn is_relevant_common_git_dir_path(rel: &Path) -> bool {
    if rel.as_os_str().is_empty() || has_lock_component(rel) {
        return false;
    }

    let mut components = rel.components();
    let Some(Component::Normal(first)) = components.next() else {
        return false;
    };
    let rest: Vec<&OsStr> = components
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part),
            _ => None,
        })
        .collect();

    if rest.is_empty() {
        return matches!(
            first.as_bytes(),
            b"HEAD" | b"packed-refs" | b"config" | b"shallow"
        );
    }

    match first.as_bytes() {
        b"refs" | b"reftable" => true,
        b"logs" => rest == [OsStr::new("refs"), OsStr::new("stash")],
        b"worktrees" => is_relevant_worktree_subpath(&rest),
        _ => false,
    }
}

fn is_relevant_worktree_subpath(rest: &[&OsStr]) -> bool {
    match rest {
        [_worktree_name] => true,
        [_worktree_name, file] => matches!(
            file.as_bytes(),
            b"HEAD" | b"gitdir" | b"locked" | b"prunable" | b"commondir"
        ),
        _ => false,
    }
}

#[cfg(test)]
fn has_non_ignored_working_paths(
    runner: &ProcessRunner,
    working_copy: &Path,
    rel_paths: &BTreeMap<Vec<u8>, WorkingPathHint>,
) -> bool {
    let mut known_dirs = HashSet::new();
    has_non_ignored_working_paths_with_stats(runner, working_copy, rel_paths, &mut known_dirs).0
}

fn has_non_ignored_working_paths_with_stats(
    runner: &ProcessRunner,
    working_copy: &Path,
    rel_paths: &BTreeMap<Vec<u8>, WorkingPathHint>,
    known_dirs: &mut HashSet<Vec<u8>>,
) -> (bool, usize) {
    if rel_paths.is_empty() {
        return (false, 0);
    }

    // Precompute all strict ancestor prefixes in the batch once so Unknown
    // directory checks run in O(N) total time instead of O(N^2).
    let mut batch_ancestors: HashSet<&[u8]> = HashSet::new();
    for path in rel_paths.keys() {
        let trimmed = path.strip_suffix(b"/").unwrap_or(path);
        for (idx, &byte) in trimmed.iter().enumerate() {
            if byte == b'/' && idx > 0 {
                batch_ancestors.insert(&trimmed[..idx]);
            }
        }
    }

    let queries: Vec<Vec<u8>> = rel_paths
        .iter()
        .map(|(path, &hint)| {
            let trimmed = path.strip_suffix(b"/").unwrap_or(path);
            let abs_path = working_copy.join(OsStr::from_bytes(trimmed));
            let is_dir = match hint {
                WorkingPathHint::Dir => {
                    if abs_path.is_dir() {
                        if known_dirs.len() < MAX_KNOWN_DIRS {
                            known_dirs.insert(trimmed.to_vec());
                        }
                        true
                    } else if abs_path.symlink_metadata().is_ok() {
                        // A non-directory (e.g. a regular file replacing a removed
                        // ignored dir in the same flush) must not get a `/` query.
                        known_dirs.remove(trimmed);
                        false
                    } else {
                        known_dirs.remove(trimmed);
                        true
                    }
                }
                WorkingPathHint::File => {
                    known_dirs.remove(trimmed);
                    false
                }
                WorkingPathHint::Unknown => {
                    let has_child = batch_ancestors.contains(trimmed);
                    if abs_path.is_dir() {
                        if known_dirs.len() < MAX_KNOWN_DIRS {
                            known_dirs.insert(trimmed.to_vec());
                        }
                        true
                    } else if has_child {
                        if abs_path.exists() && known_dirs.len() < MAX_KNOWN_DIRS {
                            known_dirs.insert(trimmed.to_vec());
                        } else {
                            known_dirs.remove(trimmed);
                        }
                        true
                    } else if abs_path.symlink_metadata().is_ok() {
                        known_dirs.remove(trimmed);
                        false
                    } else {
                        // Only treat a vanished Unknown path as a directory when
                        // prior metadata established it was a directory.
                        known_dirs.remove(trimmed)
                    }
                }
            };
            if is_dir && !path.ends_with(b"/") {
                let mut with_slash = Vec::with_capacity(trimmed.len() + 1);
                with_slash.extend_from_slice(trimmed);
                with_slash.push(b'/');
                with_slash
            } else if !is_dir && path.ends_with(b"/") {
                trimmed.to_vec()
            } else {
                path.clone()
            }
        })
        .collect();

    let query_refs: Vec<&[u8]> = queries.iter().map(Vec::as_slice).collect();
    let mut invocations = 0;
    let mut fallback_budget = MAX_CHECK_IGNORE_FALLBACK_CALLS;
    let has_non_ignored = check_ignore_queries(
        runner,
        working_copy,
        &query_refs,
        UnsafeFilterStage::SymlinksThenNestedGit,
        &mut fallback_budget,
        &mut invocations,
    );
    (has_non_ignored, invocations)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AncestorSafety {
    Safe,
    Symlink,
    NestedGit,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum UnsafeFilterStage {
    SymlinksThenNestedGit,
    NestedGitOnly,
    Done,
}

fn classify_query_ancestors(
    working_copy: &Path,
    query: &[u8],
    cache: &mut HashMap<Vec<u8>, AncestorSafety>,
) -> AncestorSafety {
    let trimmed = query.strip_suffix(b"/").unwrap_or(query);
    let mut prefix = Vec::with_capacity(trimmed.len());
    let mut components = trimmed.split(|&byte| byte == b'/').peekable();
    let mut result = AncestorSafety::Safe;
    while let Some(component) = components.next() {
        if components.peek().is_none() {
            // Strict ancestors only: `git check-ignore` accepts the link or
            // gitlink leaf itself, and only fails on paths strictly beneath it.
            break;
        }
        if component.is_empty() {
            continue;
        }
        if !prefix.is_empty() {
            prefix.push(b'/');
        }
        prefix.extend_from_slice(component);
        let safety = *cache.entry(prefix.clone()).or_insert_with(|| {
            let abs = working_copy.join(OsStr::from_bytes(&prefix));
            if fs::symlink_metadata(&abs).is_ok_and(|meta| meta.file_type().is_symlink()) {
                AncestorSafety::Symlink
            } else if abs.join(".git").symlink_metadata().is_ok() {
                AncestorSafety::NestedGit
            } else {
                AncestorSafety::Safe
            }
        });
        match safety {
            AncestorSafety::Symlink => return AncestorSafety::Symlink,
            AncestorSafety::NestedGit => result = AncestorSafety::NestedGit,
            AncestorSafety::Safe => {}
        }
    }
    result
}

fn check_ignore_queries(
    runner: &ProcessRunner,
    working_copy: &Path,
    queries: &[&[u8]],
    filter_stage: UnsafeFilterStage,
    fallback_budget: &mut usize,
    invocations: &mut usize,
) -> bool {
    if queries.is_empty() {
        return false;
    }

    // Prefix every path with `./` so Git treats leading-`:` filenames as
    // literal repository paths instead of pathspec magic.
    let mut stdin_bytes = Vec::with_capacity(queries.iter().map(|entry| entry.len() + 3).sum());
    for query in queries {
        stdin_bytes.extend_from_slice(b"./");
        stdin_bytes.extend_from_slice(query);
        stdin_bytes.push(0);
    }

    *invocations += 1;
    let Ok(output) = runner.run_git_output_with_stdin(
        working_copy,
        GitRunMode::Read,
        ["check-ignore", "--stdin", "-z"],
        &stdin_bytes,
    ) else {
        return false;
    };

    match output.exit_code {
        // Exit code 1 means none of the candidate paths matched an ignore rule.
        Some(1) => true,
        Some(0) => {
            let ignored: HashSet<&[u8]> = output
                .stdout
                .split(|&byte| byte == 0)
                .filter(|entry| !entry.is_empty())
                .map(|entry| entry.strip_prefix(b"./").unwrap_or(entry))
                .collect();
            queries.iter().any(|query| !ignored.contains(query))
        }
        _ => handle_check_ignore_error(
            runner,
            working_copy,
            queries,
            filter_stage,
            fallback_budget,
            invocations,
        ),
    }
}

fn filter_queries_by_safety<'a>(
    working_copy: &Path,
    queries: &[&'a [u8]],
    drop_target: AncestorSafety,
) -> Vec<&'a [u8]> {
    let mut ancestor_cache = HashMap::new();
    queries
        .iter()
        .copied()
        .filter(|query| {
            classify_query_ancestors(working_copy, query, &mut ancestor_cache) != drop_target
        })
        .collect()
}

fn handle_check_ignore_error(
    runner: &ProcessRunner,
    working_copy: &Path,
    queries: &[&[u8]],
    filter_stage: UnsafeFilterStage,
    fallback_budget: &mut usize,
    invocations: &mut usize,
) -> bool {
    // Exit code 128 (e.g. paths beyond a symlink or inside a submodule):
    // drop Symlink ancestors first so files under a nested `.git` aren't
    // dropped needlessly; drop NestedGit only if exit 128 persists.
    match filter_stage {
        UnsafeFilterStage::SymlinksThenNestedGit => {
            let without_symlinks =
                filter_queries_by_safety(working_copy, queries, AncestorSafety::Symlink);
            if without_symlinks.len() < queries.len() {
                return !without_symlinks.is_empty()
                    && check_ignore_queries(
                        runner,
                        working_copy,
                        &without_symlinks,
                        UnsafeFilterStage::NestedGitOnly,
                        fallback_budget,
                        invocations,
                    );
            }
            let without_nested =
                filter_queries_by_safety(working_copy, queries, AncestorSafety::NestedGit);
            if without_nested.len() < queries.len() {
                return !without_nested.is_empty()
                    && check_ignore_queries(
                        runner,
                        working_copy,
                        &without_nested,
                        UnsafeFilterStage::Done,
                        fallback_budget,
                        invocations,
                    );
            }
        }
        UnsafeFilterStage::NestedGitOnly => {
            let without_nested =
                filter_queries_by_safety(working_copy, queries, AncestorSafety::NestedGit);
            if without_nested.len() < queries.len() {
                return !without_nested.is_empty()
                    && check_ignore_queries(
                        runner,
                        working_copy,
                        &without_nested,
                        UnsafeFilterStage::Done,
                        fallback_budget,
                        invocations,
                    );
            }
        }
        UnsafeFilterStage::Done => {}
    }
    if queries.len() > 1 && *fallback_budget > 0 {
        *fallback_budget -= 1;
        let mid = queries.len() / 2;
        check_ignore_queries(
            runner,
            working_copy,
            &queries[..mid],
            UnsafeFilterStage::Done,
            fallback_budget,
            invocations,
        ) || check_ignore_queries(
            runner,
            working_copy,
            &queries[mid..],
            UnsafeFilterStage::Done,
            fallback_budget,
            invocations,
        )
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::graph::read_graph_snapshot;
    use crate::repositories::events::{OperationFinishedEvent, OperationStartedEvent};
    use crate::repositories::registry::RepositoryRegistry;
    use crate::repositories::tabs::TabManager;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use notify::event::{DataChange, RenameMode};
    use std::sync::{Condvar, Mutex, PoisonError};
    use tempfile::TempDir;

    #[derive(Default)]
    struct TestEventSink {
        changed: Mutex<Vec<RepositoryId>>,
        notify: Condvar,
    }

    impl TestEventSink {
        fn wait_for_change_count(&self, expected: usize, timeout: Duration) -> Vec<RepositoryId> {
            let mut guard = self.changed.lock().unwrap_or_else(PoisonError::into_inner);
            let deadline = Instant::now() + timeout;
            while guard.len() < expected {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let (next_guard, _) = self
                    .notify
                    .wait_timeout(guard, remaining)
                    .unwrap_or_else(PoisonError::into_inner);
                guard = next_guard;
            }
            guard.clone()
        }

        fn snapshot(&self) -> Vec<RepositoryId> {
            self.changed
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone()
        }

        fn clear(&self) {
            self.changed
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clear();
        }
    }

    fn assert_single_settled_event(sink: &TestEventSink, session_id: &RepositoryId) {
        let events = sink.wait_for_change_count(1, Duration::from_secs(3));
        assert_eq!(events, vec![session_id.clone()]);
        settle_fsevents();
        assert_eq!(
            sink.snapshot(),
            vec![session_id.clone()],
            "expected exactly one settled notification without duplicates"
        );
        sink.clear();
    }

    impl RepositoryEventSink for TestEventSink {
        fn emit_repository_changed(&self, payload: &RepositoryChangedEvent) {
            self.changed
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(payload.repository_id.clone());
            self.notify.notify_all();
        }

        fn emit_operation_started(&self, _payload: &OperationStartedEvent) {}

        fn emit_operation_finished(&self, _payload: &OperationFinishedEvent) {}
    }

    fn real_git_runner() -> Arc<ProcessRunner> {
        let env = ShellEnv::detect();
        assert!(env.executable(ExecutableKind::Git).is_some());
        Arc::new(ProcessRunner::new(Arc::new(env)))
    }

    fn init_repo(runner: &ProcessRunner, dir: &Path) {
        runner
            .run_git(dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        fs::write(dir.join("file.txt"), "hello\n").expect("write file");
        runner
            .run_git(dir, GitRunMode::Mutation, ["add", "file.txt"])
            .expect("git add");
        commit_with_test_identity(runner, dir, "initial");
    }

    fn commit_with_test_identity(runner: &ProcessRunner, dir: &Path, message: &str) {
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
                    message,
                ],
            )
            .expect("git commit");
    }

    fn settle_fsevents() {
        thread::sleep(Duration::from_millis(350));
    }

    #[test]
    fn deduplicates_watch_roots_for_standard_linked_and_separate_git_dir_repos() {
        let standard = WatchPaths {
            working_copy: PathBuf::from("/tmp/repo"),
            git_dir: PathBuf::from("/tmp/repo/.git"),
            common_git_dir: PathBuf::from("/tmp/repo/.git"),
        };
        assert_eq!(
            standard.deduplicate_watch_roots(),
            vec![PathBuf::from("/tmp/repo")]
        );

        let linked = WatchPaths {
            working_copy: PathBuf::from("/tmp/wt-feature"),
            git_dir: PathBuf::from("/tmp/repo/.git/worktrees/wt-feature"),
            common_git_dir: PathBuf::from("/tmp/repo/.git"),
        };
        assert_eq!(
            linked.deduplicate_watch_roots(),
            vec![
                PathBuf::from("/tmp/wt-feature"),
                PathBuf::from("/tmp/repo/.git"),
            ]
        );

        let separate = WatchPaths {
            working_copy: PathBuf::from("/tmp/checkout"),
            git_dir: PathBuf::from("/tmp/git-meta"),
            common_git_dir: PathBuf::from("/tmp/git-meta"),
        };
        assert_eq!(
            separate.deduplicate_watch_roots(),
            vec![
                PathBuf::from("/tmp/checkout"),
                PathBuf::from("/tmp/git-meta"),
            ]
        );
    }

    #[test]
    fn filters_lock_files_and_detects_index_rename_and_worktree_refs() {
        let paths = WatchPaths {
            working_copy: PathBuf::from("/tmp/wt"),
            git_dir: PathBuf::from("/tmp/main/.git/worktrees/wt"),
            common_git_dir: PathBuf::from("/tmp/main/.git"),
        };

        assert_eq!(
            classify_event_path(
                Path::new("/tmp/main/.git/worktrees/wt/index.lock"),
                EventKind::Create(CreateKind::File),
                &paths,
            ),
            PathClass::Ignore
        );
        assert_eq!(
            classify_event_path(
                Path::new("/tmp/main/.git/worktrees/wt/index"),
                EventKind::Modify(ModifyKind::Name(RenameMode::Any)),
                &paths,
            ),
            PathClass::GitState
        );
        assert_eq!(
            classify_event_path(
                Path::new("/tmp/main/.git/refs/heads/feature.lock"),
                EventKind::Create(CreateKind::File),
                &paths,
            ),
            PathClass::Ignore
        );
        assert_eq!(
            classify_event_path(
                Path::new("/tmp/main/.git/refs/heads/feature"),
                EventKind::Modify(ModifyKind::Name(RenameMode::Any)),
                &paths,
            ),
            PathClass::GitState
        );
        // Main worktree's index is unrelated to the linked worktree session.
        assert_eq!(
            classify_event_path(
                Path::new("/tmp/main/.git/index"),
                EventKind::Modify(ModifyKind::Name(RenameMode::Any)),
                &paths,
            ),
            PathClass::Ignore
        );
        // Main worktree's HEAD affects detached worktree tips in the graph.
        assert_eq!(
            classify_event_path(
                Path::new("/tmp/main/.git/HEAD"),
                EventKind::Modify(ModifyKind::Name(RenameMode::Any)),
                &paths,
            ),
            PathClass::GitState
        );
        // Linked worktree `.git` file is excluded from working-copy check-ignore.
        assert_eq!(
            classify_event_path(
                Path::new("/tmp/wt/.git"),
                EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                &paths,
            ),
            PathClass::Ignore
        );

        let mut state = DebounceState::default();
        let rename_event = Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Any)))
            .add_path(PathBuf::from("/tmp/main/.git/worktrees/wt/index.lock"))
            .add_path(PathBuf::from("/tmp/main/.git/worktrees/wt/index"));
        state.ingest_event(
            &rename_event,
            &paths,
            Instant::now(),
            DEFAULT_DEBOUNCE_WINDOW,
        );
        assert!(state.pending_relevant);
    }

    #[test]
    fn classifies_nested_bare_and_git_dir_root_replacements() {
        let paths = WatchPaths {
            working_copy: PathBuf::from("/tmp/wt"),
            git_dir: PathBuf::from("/tmp/main/.git/worktrees/wt"),
            common_git_dir: PathBuf::from("/tmp/main/.git"),
        };

        // Worktree nested directly inside a bare common git dir must classify
        // working-copy edits as WorkingCopy rather than ignoring under common_git_dir.
        let nested_bare = WatchPaths {
            working_copy: PathBuf::from("/tmp/bare.git/checkout"),
            git_dir: PathBuf::from("/tmp/bare.git/worktrees/checkout"),
            common_git_dir: PathBuf::from("/tmp/bare.git"),
        };
        assert_eq!(
            classify_event_path(
                Path::new("/tmp/bare.git/checkout/src/main.rs"),
                EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                &nested_bare,
            ),
            PathClass::WorkingCopy {
                rel_bytes: b"src/main.rs".to_vec(),
                hint: WorkingPathHint::File,
            }
        );
        assert_eq!(
            classify_event_path(
                Path::new("/tmp/bare.git/refs/heads/main"),
                EventKind::Modify(ModifyKind::Name(RenameMode::Any)),
                &nested_bare,
            ),
            PathClass::GitState
        );

        // Root replacement events on git_dir / common_git_dir notify, whereas metadata mtime does not.
        assert_eq!(
            classify_event_path(
                Path::new("/tmp/main/.git"),
                EventKind::Modify(ModifyKind::Name(RenameMode::Any)),
                &paths,
            ),
            PathClass::GitState
        );
        assert_eq!(
            classify_event_path(
                Path::new("/tmp/main/.git"),
                EventKind::Modify(ModifyKind::Metadata(MetadataKind::Any)),
                &paths,
            ),
            PathClass::Ignore
        );
    }

    #[test]
    fn isolates_symlink_and_submodule_batches_and_distinguishes_vanished_files_from_dirs() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let external_dir = temp.path().join("external");
        fs::create_dir_all(&repo_dir).expect("create repo");
        fs::create_dir_all(&external_dir).expect("create external");
        init_repo(&runner, &repo_dir);
        fs::write(repo_dir.join(".gitignore"), "node_modules/\ncache/\n:foo\n")
            .expect("write gitignore");
        runner
            .run_git(&repo_dir, GitRunMode::Mutation, ["add", ".gitignore"])
            .expect("add gitignore");
        commit_with_test_identity(&runner, &repo_dir, "ignore dirs");

        // A path beyond a symlink causes git check-ignore to exit 128; valid
        // sibling paths in the same batch must still be detected.
        std::os::unix::fs::symlink(&external_dir, repo_dir.join("sym")).expect("symlink");
        fs::write(external_dir.join("inside.txt"), "x\n").expect("write external");
        fs::write(repo_dir.join("valid.txt"), "y\n").expect("write valid");

        let mut mixed = BTreeMap::new();
        mixed.insert(b"sym/inside.txt".to_vec(), WorkingPathHint::File);
        mixed.insert(b"valid.txt".to_vec(), WorkingPathHint::File);
        assert!(has_non_ignored_working_paths(&runner, &repo_dir, &mixed));

        let mut symlink_only = BTreeMap::new();
        symlink_only.insert(b"sym/inside.txt".to_vec(), WorkingPathHint::File);
        assert!(!has_non_ignored_working_paths(
            &runner,
            &repo_dir,
            &symlink_only
        ));

        // 256 paths inside a registered submodule must be dropped in
        // bulk rather than spawning O(N) git check-ignore subprocesses.
        let sub_dir = repo_dir.join("sub");
        fs::create_dir_all(&sub_dir).expect("create submodule dir");
        init_repo(&runner, &sub_dir);
        runner
            .run_git(&repo_dir, GitRunMode::Mutation, ["add", "sub"])
            .expect("stage submodule gitlink");
        commit_with_test_identity(&runner, &repo_dir, "register submodule");
        let mut sub_only = BTreeMap::new();
        for idx in 0..256 {
            sub_only.insert(
                format!("sub/file-{idx:03}.txt").into_bytes(),
                WorkingPathHint::File,
            );
        }
        let mut known_dirs = HashSet::new();
        let (sub_changed, sub_invocations) = has_non_ignored_working_paths_with_stats(
            &runner,
            &repo_dir,
            &sub_only,
            &mut known_dirs,
        );
        assert!(!sub_changed);
        assert_eq!(sub_invocations, 1);

        let mut sub_and_valid = sub_only;
        sub_and_valid.insert(b"valid.txt".to_vec(), WorkingPathHint::File);
        let (mixed_sub_changed, mixed_sub_invocations) = has_non_ignored_working_paths_with_stats(
            &runner,
            &repo_dir,
            &sub_and_valid,
            &mut known_dirs,
        );
        assert!(mixed_sub_changed);
        assert_eq!(mixed_sub_invocations, 2);
    }

    #[test]
    fn distinguishes_vanished_files_and_replaced_dirs() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        fs::create_dir_all(&repo_dir).expect("create repo");
        init_repo(&runner, &repo_dir);
        fs::write(repo_dir.join(".gitignore"), "node_modules/\ncache/\n").expect("write gitignore");
        runner
            .run_git(&repo_dir, GitRunMode::Mutation, ["add", ".gitignore"])
            .expect("add gitignore");
        commit_with_test_identity(&runner, &repo_dir, "ignore dirs");
        let mut known_dirs = HashSet::new();

        // An observed ignored directory moved/deleted with Unknown hint stays suppressed.
        fs::create_dir_all(repo_dir.join("node_modules")).expect("create node_modules");
        let mut seen_dir = BTreeMap::new();
        seen_dir.insert(b"node_modules".to_vec(), WorkingPathHint::Unknown);
        assert!(
            !has_non_ignored_working_paths_with_stats(
                &runner,
                &repo_dir,
                &seen_dir,
                &mut known_dirs
            )
            .0
        );
        fs::remove_dir_all(repo_dir.join("node_modules")).expect("remove node_modules");
        assert!(
            !has_non_ignored_working_paths_with_stats(
                &runner,
                &repo_dir,
                &seen_dir,
                &mut known_dirs
            )
            .0
        );

        // An untracked regular file named `cache` is NOT matched by `cache/` in
        // `.gitignore`, so moving it out without a type hint must NOT be suppressed.
        let mut vanished_file = BTreeMap::new();
        vanished_file.insert(b"cache".to_vec(), WorkingPathHint::Unknown);
        assert!(
            has_non_ignored_working_paths_with_stats(
                &runner,
                &repo_dir,
                &vanished_file,
                &mut known_dirs
            )
            .0
        );

        // Replacing an ignored `cache/` directory with a regular file in the
        // same flush (where Remove(Folder)'s Dir hint won merge) still notifies.
        fs::write(repo_dir.join("cache"), "file content\n").expect("write cache file");
        let mut dir_replaced_by_file = BTreeMap::new();
        dir_replaced_by_file.insert(b"cache".to_vec(), WorkingPathHint::Dir);
        assert!(
            has_non_ignored_working_paths_with_stats(
                &runner,
                &repo_dir,
                &dir_replaced_by_file,
                &mut known_dirs
            )
            .0
        );
    }

    #[test]
    fn isolates_nested_repos_and_literal_pathspec_names() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        let external_dir = temp.path().join("external");
        fs::create_dir_all(&repo_dir).expect("create repo");
        fs::create_dir_all(&external_dir).expect("create external");
        init_repo(&runner, &repo_dir);
        fs::write(repo_dir.join(".gitignore"), ":foo\n").expect("write gitignore");
        runner
            .run_git(&repo_dir, GitRunMode::Mutation, ["add", ".gitignore"])
            .expect("add gitignore");
        commit_with_test_identity(&runner, &repo_dir, "ignore colon file");
        std::os::unix::fs::symlink(&external_dir, repo_dir.join("sym")).expect("symlink");
        fs::write(external_dir.join("inside.txt"), "x\n").expect("write external");
        let mut known_dirs = HashSet::new();

        // Tracked files inside an unregistered nested repo must not be dropped when
        // a symlink sibling in the same batch triggers exit 128.
        let nested_repo = repo_dir.join("nested");
        fs::create_dir_all(&nested_repo).expect("create nested dir");
        fs::write(nested_repo.join("tracked.txt"), "tracked\n").expect("write nested tracked");
        runner
            .run_git(
                &repo_dir,
                GitRunMode::Mutation,
                ["add", "nested/tracked.txt"],
            )
            .expect("stage nested tracked file");
        commit_with_test_identity(&runner, &repo_dir, "track nested file");
        init_repo(&runner, &nested_repo);
        let mut nested_plus_symlink = BTreeMap::new();
        nested_plus_symlink.insert(b"sym/inside.txt".to_vec(), WorkingPathHint::File);
        nested_plus_symlink.insert(b"nested/tracked.txt".to_vec(), WorkingPathHint::File);
        assert!(
            has_non_ignored_working_paths_with_stats(
                &runner,
                &repo_dir,
                &nested_plus_symlink,
                &mut known_dirs
            )
            .0
        );

        // Literal filenames with leading `:` (such as `:foo` and `:(glob)foo`)
        // are prefixed with `./` so Git does not treat them as pathspec magic.
        fs::write(repo_dir.join(":foo"), "ignored\n").expect("write :foo");
        fs::write(repo_dir.join(":(glob)foo"), "not ignored\n").expect("write :(glob)foo");
        let mut colon_ignored = BTreeMap::new();
        colon_ignored.insert(b":foo".to_vec(), WorkingPathHint::File);
        assert!(
            !has_non_ignored_working_paths_with_stats(
                &runner,
                &repo_dir,
                &colon_ignored,
                &mut known_dirs
            )
            .0
        );
        let mut colon_magic_literal = BTreeMap::new();
        colon_magic_literal.insert(b":(glob)foo".to_vec(), WorkingPathHint::File);
        assert!(
            has_non_ignored_working_paths_with_stats(
                &runner,
                &repo_dir,
                &colon_magic_literal,
                &mut known_dirs
            )
            .0
        );
    }

    #[test]
    fn watches_commits_branches_checkouts_adds_and_ignores_locks_and_gitignored_dirs() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let sink = Arc::new(TestEventSink::default());
            let event_sink: Arc<dyn RepositoryEventSink> = sink.clone();
            let registry = RepositoryRegistry::with_event_sink(event_sink);
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("create repo dir");
            init_repo(&runner, &repo_dir);
            fs::write(repo_dir.join(".gitignore"), "node_modules/\n").expect("write gitignore");
            runner
                .run_git(&repo_dir, GitRunMode::Mutation, ["add", ".gitignore"])
                .expect("add gitignore");
            commit_with_test_identity(&runner, &repo_dir, "ignore node_modules");

            let session = registry
                .open(&runner, repo_dir.clone())
                .await
                .expect("open");
            settle_fsevents();
            sink.clear();

            // 1. Writes under an ignored directory produce no event.
            let ignored_dir = repo_dir.join("node_modules").join("pkg");
            fs::create_dir_all(&ignored_dir).expect("create node_modules");
            fs::write(ignored_dir.join("index.js"), "export const x = 1;\n")
                .expect("write ignored file");
            fs::remove_dir_all(repo_dir.join("node_modules")).expect("remove node_modules");
            let events = sink.wait_for_change_count(1, Duration::from_millis(600));
            assert!(
                events.is_empty(),
                "ignored directory must produce no event, got {events:?}"
            );

            // 2. Creating and removing index.lock produces no event.
            let lock_path = fs::canonicalize(&repo_dir)
                .expect("canonical repo")
                .join(".git")
                .join("index.lock");
            fs::write(&lock_path, "").expect("create index.lock");
            fs::remove_file(&lock_path).expect("remove index.lock");
            let events = sink.wait_for_change_count(1, Duration::from_millis(600));
            assert!(
                events.is_empty(),
                "index.lock create/remove must produce no event, got {events:?}"
            );

            // 3. Re-reading the graph uses GIT_OPTIONAL_LOCKS=0 and produces no event.
            let _snapshot = read_graph_snapshot(&runner, &repo_dir, None).expect("read snapshot");
            let events = sink.wait_for_change_count(1, Duration::from_millis(600));
            assert!(
                events.is_empty(),
                "read_graph_snapshot must not retrigger watcher, got {events:?}"
            );

            // 4. `git add` alone (after file write has settled) produces one debounced event.
            fs::write(repo_dir.join("file.txt"), "updated\n").expect("write tracked file");
            assert_single_settled_event(&sink, &session.id);

            runner
                .run_git(&repo_dir, GitRunMode::Mutation, ["add", "file.txt"])
                .expect("git add");
            assert_single_settled_event(&sink, &session.id);

            // 5. `git commit` produces one debounced event.
            commit_with_test_identity(&runner, &repo_dir, "second commit");
            assert_single_settled_event(&sink, &session.id);

            // 6. `git branch` creation produces one debounced event.
            runner
                .run_git(&repo_dir, GitRunMode::Mutation, ["branch", "feature"])
                .expect("git branch");
            assert_single_settled_event(&sink, &session.id);

            // 7. `git checkout` produces one debounced event.
            runner
                .run_git(&repo_dir, GitRunMode::Mutation, ["checkout", "feature"])
                .expect("git checkout");
            assert_single_settled_event(&sink, &session.id);

            // 8. Closing the session stops the watcher.
            registry.close(&session.id).expect("close session");
            fs::write(repo_dir.join("after-close.txt"), "after\n").expect("write after close");
            runner
                .run_git(&repo_dir, GitRunMode::Mutation, ["add", "after-close.txt"])
                .expect("add after close");
            commit_with_test_identity(&runner, &repo_dir, "after close");
            let events = sink.wait_for_change_count(1, Duration::from_millis(600));
            assert!(
                events.is_empty(),
                "closed session must emit no events, got {events:?}"
            );
        });
    }

    #[test]
    fn watches_refs_changed_from_linked_worktree_and_stops_on_tab_close() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let sink = Arc::new(TestEventSink::default());
            let event_sink: Arc<dyn RepositoryEventSink> = sink.clone();
            let registry = Arc::new(RepositoryRegistry::with_event_sink(event_sink));
            let tabs = TabManager::new();
            let temp = TempDir::new().expect("temp dir");
            let main_repo = temp.path().join("main-repo");
            let linked_wt = temp.path().join("linked-wt");
            fs::create_dir_all(&main_repo).expect("create main repo");
            init_repo(&runner, &main_repo);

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
                        OsStr::new("wt-branch"),
                        linked_wt.as_os_str(),
                    ],
                )
                .expect("create linked worktree");

            // Open the main repo as well and create a ref from the linked worktree.
            let main_session = registry
                .open(&runner, main_repo.clone())
                .await
                .expect("open main repo");
            settle_fsevents();
            sink.clear();

            runner
                .run_git(
                    &linked_wt,
                    GitRunMode::Mutation,
                    ["branch", "created-in-linked-wt"],
                )
                .expect("create branch in linked worktree");
            let events = sink.wait_for_change_count(1, Duration::from_secs(3));
            assert_eq!(events, vec![main_session.id.clone()]);
            registry.close(&main_session.id).expect("close main repo");
            settle_fsevents();
            sink.clear();

            // Open the linked worktree in a tab, and watch common git dir.
            let snapshot = tabs
                .open(&runner, &registry, linked_wt.clone())
                .await
                .expect("open linked worktree tab");
            let (tab_id, repo_id) = snapshot
                .tabs
                .iter()
                .find_map(|entry| match entry {
                    crate::repositories::tabs::TabEntry::Open { id, repository } => {
                        Some((id.clone(), repository.id.clone()))
                    }
                    crate::repositories::tabs::TabEntry::NotFound { .. } => None,
                })
                .expect("expected open tab");
            settle_fsevents();
            sink.clear();

            // Mutating a ref from the main repo must notify the open linked-worktree tab.
            runner
                .run_git(
                    &main_repo,
                    GitRunMode::Mutation,
                    ["branch", "created-in-main"],
                )
                .expect("create branch in main");
            let events = sink.wait_for_change_count(1, Duration::from_secs(3));
            assert_eq!(events, vec![repo_id]);
            settle_fsevents();
            sink.clear();

            // Closing the tab stops the watcher (AC-004).
            tabs.close(&registry, &tab_id, None, None, None)
                .await
                .expect("close tab");
            runner
                .run_git(
                    &main_repo,
                    GitRunMode::Mutation,
                    ["branch", "after-tab-close"],
                )
                .expect("branch after tab close");
            let events = sink.wait_for_change_count(1, Duration::from_millis(600));
            assert!(
                events.is_empty(),
                "closing tab must stop watching, got {events:?}"
            );
        });
    }
}
