use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};
use tauri::async_runtime::{Mutex as AsyncMutex, spawn_blocking};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::runner::ProcessRunner;
use crate::repositories::events::{
    OperationFinishedEvent, OperationStartedEvent, RepositoryEventSink,
};

/// Opaque backend identifier for an open repository working copy.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(transparent)]
#[ts(type = "string")]
pub struct RepositoryId(String);

impl RepositoryId {
    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for RepositoryId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Public summary of an open repository session. The canonical filesystem path
/// stays inside the Rust backend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RepositorySession {
    pub id: RepositoryId,
    pub name: String,
}

#[derive(Debug)]
struct RepositoryHandle {
    session: RepositorySession,
    canonical_path: PathBuf,
    operation_lock: AsyncMutex<()>,
}

#[derive(Debug, Default)]
struct RegistryState {
    next_id: u64,
    order: Vec<RepositoryId>,
    by_id: HashMap<RepositoryId, Arc<RepositoryHandle>>,
    by_path: HashMap<PathBuf, RepositoryId>,
}

/// Owns open repository sessions, mapping each canonical working-copy path to
/// one `RepositoryId` and serializing mutating operations per repository.
#[derive(Debug, Default)]
pub(crate) struct RepositoryRegistry {
    state: Mutex<RegistryState>,
}

impl RepositoryRegistry {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Resolves `path` to its canonical git working-copy root without holding
    /// the registry lock, then registers or reuses its session.
    pub(crate) async fn open(
        &self,
        runner: &Arc<ProcessRunner>,
        path: PathBuf,
    ) -> Result<RepositorySession, CommandError> {
        let runner = Arc::clone(runner);
        let canonical_path = spawn_blocking(move || runner.resolve_working_copy_root(&path))
            .await
            .map_err(|error| CommandError::internal(format!("Task join error: {error}")))??;

        Ok(self.register_canonical_path(canonical_path))
    }

    pub(crate) fn register_canonical_path(&self, canonical_path: PathBuf) -> RepositorySession {
        let mut guard = lock_state(&self.state);
        if let Some(existing_id) = guard.by_path.get(&canonical_path).cloned()
            && let Some(handle) = guard.by_id.get(&existing_id)
        {
            return handle.session.clone();
        }

        guard.next_id += 1;
        let id = RepositoryId(format!("repo-{}", guard.next_id));
        let name = display_name_for_path(&canonical_path);
        let session = RepositorySession {
            id: id.clone(),
            name,
        };
        let handle = Arc::new(RepositoryHandle {
            session: session.clone(),
            canonical_path: canonical_path.clone(),
            operation_lock: AsyncMutex::new(()),
        });

        guard.order.push(id.clone());
        guard.by_path.insert(canonical_path, id.clone());
        guard.by_id.insert(id, handle);

        session
    }

    pub(crate) fn close(&self, repository_id: &RepositoryId) -> Result<(), CommandError> {
        let mut guard = lock_state(&self.state);
        let Some(handle) = guard.by_id.remove(repository_id) else {
            return Err(CommandError::repository_not_found(repository_id.as_str()));
        };
        guard.by_path.remove(&handle.canonical_path);
        guard.order.retain(|id| id != repository_id);
        Ok(())
    }

    pub(crate) fn list(&self) -> Vec<RepositorySession> {
        let guard = lock_state(&self.state);
        guard
            .order
            .iter()
            .filter_map(|id| guard.by_id.get(id).map(|handle| handle.session.clone()))
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn path_for(&self, repository_id: &RepositoryId) -> Result<PathBuf, CommandError> {
        let handle = self.handle_for(repository_id)?;
        Ok(handle.canonical_path.clone())
    }

    /// Single entry point for mutating operations on a repository. Acquires the
    /// per-repository operation lock, emits `operation-started`, runs `task`
    /// on a blocking thread, and emits `operation-finished` before releasing
    /// the lock.
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "single entry point used by mutating commands starting in slice 2"
        )
    )]
    pub(crate) async fn run_mutating_operation<T, F>(
        &self,
        repository_id: &RepositoryId,
        operation: impl Into<String>,
        events: &dyn RepositoryEventSink,
        task: F,
    ) -> Result<T, CommandError>
    where
        T: Send + 'static,
        F: FnOnce(PathBuf) -> Result<T, CommandError> + Send + 'static,
    {
        let handle = self.handle_for(repository_id)?;
        let operation_name = operation.into();

        let _operation_guard = handle.operation_lock.lock().await;
        events.emit_operation_started(&OperationStartedEvent {
            repository_id: handle.session.id.clone(),
            operation: operation_name.clone(),
        });

        let repo_path = handle.canonical_path.clone();
        let result = match spawn_blocking(move || task(repo_path)).await {
            Ok(outcome) => outcome,
            Err(error) => Err(CommandError::internal(format!("Task join error: {error}"))),
        };

        events.emit_operation_finished(&OperationFinishedEvent {
            repository_id: handle.session.id.clone(),
            operation: operation_name,
            succeeded: result.is_ok(),
        });

        result
    }

    /// Runs a concurrent read-only operation against a repository without
    /// acquiring the per-repository mutation lock.
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "used by read commands starting in slice 1 (NOT-985)"
        )
    )]
    pub(crate) async fn run_read_operation<T, F>(
        &self,
        repository_id: &RepositoryId,
        task: F,
    ) -> Result<T, CommandError>
    where
        T: Send + 'static,
        F: FnOnce(PathBuf) -> Result<T, CommandError> + Send + 'static,
    {
        let handle = self.handle_for(repository_id)?;
        let repo_path = handle.canonical_path.clone();
        spawn_blocking(move || task(repo_path))
            .await
            .map_err(|error| CommandError::internal(format!("Task join error: {error}")))?
    }

    fn handle_for(
        &self,
        repository_id: &RepositoryId,
    ) -> Result<Arc<RepositoryHandle>, CommandError> {
        let guard = lock_state(&self.state);
        guard
            .by_id
            .get(repository_id)
            .cloned()
            .ok_or_else(|| CommandError::repository_not_found(repository_id.as_str()))
    }
}

fn lock_state(mutex: &Mutex<RegistryState>) -> MutexGuard<'_, RegistryState> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn display_name_for_path(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::error::FailureClass;
    use crate::git::runner::GitRunMode;
    use crate::repositories::events::RepositoryChangedEvent;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::sync::Barrier;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum RecordedEvent {
        Changed(RepositoryId),
        Started(RepositoryId, String),
        Finished(RepositoryId, String, bool),
    }

    #[derive(Default)]
    struct TestEventSink {
        events: Mutex<Vec<RecordedEvent>>,
    }

    impl TestEventSink {
        fn snapshot(&self) -> Vec<RecordedEvent> {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone()
        }
    }

    impl RepositoryEventSink for TestEventSink {
        fn emit_repository_changed(&self, payload: &RepositoryChangedEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedEvent::Changed(payload.repository_id.clone()));
        }

        fn emit_operation_started(&self, payload: &OperationStartedEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedEvent::Started(
                    payload.repository_id.clone(),
                    payload.operation.clone(),
                ));
        }

        fn emit_operation_finished(&self, payload: &OperationFinishedEvent) {
            self.events
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(RecordedEvent::Finished(
                    payload.repository_id.clone(),
                    payload.operation.clone(),
                    payload.succeeded,
                ));
        }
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
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "user.email", "canopy@example.com"],
            )
            .expect("git config email");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["config", "user.name", "Canopy Test"],
            )
            .expect("git config name");
        fs::write(dir.join("file.txt"), "hello\n").expect("write file");
        runner
            .run_git(dir, GitRunMode::Mutation, ["add", "file.txt"])
            .expect("git add");
        runner
            .run_git(
                dir,
                GitRunMode::Mutation,
                ["commit", "--no-gpg-sign", "-m", "initial"],
            )
            .expect("git commit");
    }

    #[test]
    fn assigns_one_id_per_canonical_working_copy_and_closes_cleanly() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let registry = RepositoryRegistry::new();
            let temp = TempDir::new().expect("temp dir");

            let repo_a = temp.path().join("repo-a");
            let nested_a = repo_a.join("sub").join("dir");
            let repo_b = temp.path().join("repo-b");
            let symlink_a = temp.path().join("repo-a-link");
            fs::create_dir_all(&nested_a).expect("create nested");
            fs::create_dir_all(&repo_b).expect("create repo-b");
            init_repo(&runner, &repo_a);
            init_repo(&runner, &repo_b);
            symlink(&repo_a, &symlink_a).expect("create symlink");

            let session_a = registry
                .open(&runner, repo_a.clone())
                .await
                .expect("open repo-a");
            let session_nested = registry.open(&runner, nested_a).await.expect("open nested");
            let session_link = registry
                .open(&runner, symlink_a)
                .await
                .expect("open symlink");
            let session_b = registry.open(&runner, repo_b).await.expect("open repo-b");

            assert_eq!(session_a.id, session_nested.id);
            assert_eq!(session_a.id, session_link.id);
            assert_eq!(session_a.name, "repo-a");
            assert_ne!(session_a.id, session_b.id);
            assert_eq!(registry.list(), vec![session_a.clone(), session_b.clone()]);
            assert_eq!(
                registry.path_for(&session_a.id).expect("path_for"),
                fs::canonicalize(&repo_a).expect("canonicalize")
            );

            registry.close(&session_a.id).expect("close repo-a");
            assert_eq!(registry.list(), vec![session_b]);
            assert!(registry.close(&session_a.id).is_err());
        });
    }

    #[test]
    fn serializes_mutations_per_repository_and_orders_events() {
        tauri::async_runtime::block_on(async {
            let registry = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("create repo dir");

            let session = registry.register_canonical_path(repo_dir);
            let sink = Arc::new(TestEventSink::default());

            let active_mutations = Arc::new(AtomicUsize::new(0));
            let max_concurrent = Arc::new(AtomicUsize::new(0));

            let reg_first = Arc::clone(&registry);
            let sink_first = Arc::clone(&sink);
            let id_first = session.id.clone();
            let active_first = Arc::clone(&active_mutations);
            let max_first = Arc::clone(&max_concurrent);
            let mut_first = tauri::async_runtime::spawn(async move {
                reg_first
                    .run_mutating_operation(&id_first, "op-1", sink_first.as_ref(), move |_| {
                        let current = active_first.fetch_add(1, Ordering::SeqCst) + 1;
                        max_first.fetch_max(current, Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(60));
                        active_first.fetch_sub(1, Ordering::SeqCst);
                        Ok("first")
                    })
                    .await
            });

            let reg_second = Arc::clone(&registry);
            let sink_second = Arc::clone(&sink);
            let id_second = session.id.clone();
            let active_second = Arc::clone(&active_mutations);
            let max_second = Arc::clone(&max_concurrent);
            let mut_second = tauri::async_runtime::spawn(async move {
                reg_second
                    .run_mutating_operation(&id_second, "op-2", sink_second.as_ref(), move |_| {
                        let current = active_second.fetch_add(1, Ordering::SeqCst) + 1;
                        max_second.fetch_max(current, Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(20));
                        active_second.fetch_sub(1, Ordering::SeqCst);
                        Err::<(), _>(CommandError::internal("simulated mutation failure"))
                    })
                    .await
            });

            let first_outcome = mut_first.await.expect("join mut 1");
            let second_outcome = mut_second.await.expect("join mut 2");
            assert_eq!(first_outcome.expect("op-1 succeeds"), "first");
            assert!(second_outcome.is_err());
            assert_eq!(max_concurrent.load(Ordering::SeqCst), 1);

            let recorded = sink.snapshot();
            assert_eq!(recorded.len(), 4);
            let is_ordered = matches!(
                recorded.as_slice(),
                [
                    RecordedEvent::Started(r1, n1),
                    RecordedEvent::Finished(r2, n2, ok1),
                    RecordedEvent::Started(r3, n3),
                    RecordedEvent::Finished(r4, n4, ok2),
                ] if r1 == &session.id
                    && r2 == &session.id
                    && r3 == &session.id
                    && r4 == &session.id
                    && n1 == n2
                    && n3 == n4
                    && n1 != n3
                    && *ok1 == (n1 == "op-1")
                    && *ok2 == (n3 == "op-1")
            );
            assert!(is_ordered, "unexpected event sequence: {recorded:?}");
        });
    }

    #[test]
    fn allows_concurrent_reads_and_parallel_mutations_across_repositories() {
        tauri::async_runtime::block_on(async {
            let registry = Arc::new(RepositoryRegistry::new());
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            let other_dir = temp.path().join("other");
            fs::create_dir_all(&repo_dir).expect("create repo dir");
            fs::create_dir_all(&other_dir).expect("create other dir");

            let session = registry.register_canonical_path(repo_dir);
            let other_session = registry.register_canonical_path(other_dir);
            let sink = Arc::new(TestEventSink::default());

            // Two concurrent reads on the same repository overlap via a Barrier.
            let read_barrier = Arc::new(Barrier::new(2));
            let barrier_read_a = Arc::clone(&read_barrier);
            let barrier_read_b = Arc::clone(&read_barrier);
            let reg_read_a = Arc::clone(&registry);
            let reg_read_b = Arc::clone(&registry);
            let repo_read_a = session.id.clone();
            let repo_read_b = session.id.clone();

            let read_a = tauri::async_runtime::spawn(async move {
                reg_read_a
                    .run_read_operation(&repo_read_a, move |_| {
                        barrier_read_a.wait();
                        Ok(1_u32)
                    })
                    .await
            });
            let read_b = tauri::async_runtime::spawn(async move {
                reg_read_b
                    .run_read_operation(&repo_read_b, move |_| {
                        barrier_read_b.wait();
                        Ok(2_u32)
                    })
                    .await
            });

            assert_eq!(read_a.await.expect("join read 1").expect("read 1"), 1);
            assert_eq!(read_b.await.expect("join read 2").expect("read 2"), 2);

            // Mutations on distinct repositories overlap concurrently.
            let repo_barrier = Arc::new(Barrier::new(2));
            let barrier_a = Arc::clone(&repo_barrier);
            let barrier_b = Arc::clone(&repo_barrier);
            let reg_a = Arc::clone(&registry);
            let reg_b = Arc::clone(&registry);
            let sink_a = Arc::clone(&sink);
            let sink_b = Arc::clone(&sink);
            let id_a = session.id.clone();
            let id_b = other_session.id.clone();

            let task_a = tauri::async_runtime::spawn(async move {
                reg_a
                    .run_mutating_operation(&id_a, "op-a", sink_a.as_ref(), move |_| {
                        barrier_a.wait();
                        Ok(())
                    })
                    .await
            });
            let task_b = tauri::async_runtime::spawn(async move {
                reg_b
                    .run_mutating_operation(&id_b, "op-b", sink_b.as_ref(), move |_| {
                        barrier_b.wait();
                        Ok(())
                    })
                    .await
            });

            task_a.await.expect("join task_a").expect("op-a ok");
            task_b.await.expect("join task_b").expect("op-b ok");

            sink.emit_repository_changed(&RepositoryChangedEvent {
                repository_id: session.id.clone(),
            });
            assert!(matches!(
                sink.snapshot().last(),
                Some(RecordedEvent::Changed(id)) if id == &session.id
            ));
        });
    }

    #[test]
    fn mutating_entry_point_surfaces_index_lock_and_emits_events() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let registry = RepositoryRegistry::new();
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("create repo dir");
            init_repo(&runner, &repo_dir);

            let session = registry
                .open(&runner, repo_dir.clone())
                .await
                .expect("open repo");
            let lock_path = fs::canonicalize(&repo_dir)
                .expect("canonical repo")
                .join(".git")
                .join("index.lock");
            fs::write(&lock_path, "locked\n").expect("create lock file");
            fs::write(repo_dir.join("new.txt"), "hello\n").expect("write file");

            let sink = TestEventSink::default();
            let runner_clone = Arc::clone(&runner);
            let err = registry
                .run_mutating_operation(&session.id, "stage", &sink, move |cwd| {
                    runner_clone
                        .run_git(&cwd, GitRunMode::Mutation, ["add", "new.txt"])
                        .map(|_| ())
                })
                .await
                .expect_err("mutation must report index lock");

            assert_eq!(
                err.failure_class,
                FailureClass::IndexLocked {
                    lock_path: lock_path.to_string_lossy().into_owned(),
                }
            );
            assert!(lock_path.exists());
            assert_eq!(
                sink.snapshot(),
                vec![
                    RecordedEvent::Started(session.id.clone(), "stage".to_owned()),
                    RecordedEvent::Finished(session.id, "stage".to_owned(), false),
                ]
            );
        });
    }
}
