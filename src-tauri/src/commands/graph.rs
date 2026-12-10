use tauri::State;

use crate::commands::BackendState;
use crate::git::error::CommandError;
use crate::git::graph::{GraphSnapshot, read_graph_snapshot, read_history_page_for_repo};
use crate::git::history::HistoryPage;
use crate::repositories::registry::RepositoryId;

/// Returns the initial graph snapshot (refs, `HEAD`, worktrees, and first page
/// of topological commit history) for an open repository session.
#[tauri::command]
pub(crate) async fn get_graph_snapshot(
    repository_id: RepositoryId,
    page_size: Option<u32>,
    state: State<'_, BackendState>,
) -> Result<GraphSnapshot, CommandError> {
    let runner = state.runner().await?;
    state
        .repositories()
        .run_read_operation(&repository_id, move |repo_path| {
            read_graph_snapshot(&runner, &repo_path, page_size)
        })
        .await
}

/// Returns a subsequent page of topological commit history for an open
/// repository session.
///
/// Offsets are evaluated against the repository's live ref, worktree, and stash
/// state; callers must reload from `offset = 0` after any `repository-changed`
/// event (AC-015).
#[tauri::command]
pub(crate) async fn get_graph_history_page(
    repository_id: RepositoryId,
    offset: u32,
    page_size: Option<u32>,
    state: State<'_, BackendState>,
) -> Result<HistoryPage, CommandError> {
    let runner = state.runner().await?;
    state
        .repositories()
        .run_read_operation(&repository_id, move |repo_path| {
            read_history_page_for_repo(&runner, &repo_path, offset, page_size)
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::refs::HeadState;
    use crate::git::runner::{GitRunMode, ProcessRunner};
    use crate::repositories::registry::RepositoryRegistry;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::fs;
    use std::path::Path;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn real_git_runner() -> Arc<ProcessRunner> {
        let env = ShellEnv::detect();
        assert!(env.executable(ExecutableKind::Git).is_some());
        Arc::new(ProcessRunner::new(Arc::new(env)))
    }

    fn init_and_commit(runner: &ProcessRunner, repo_dir: &Path, count: usize) {
        runner
            .run_git(repo_dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        for i in 1..=count {
            fs::write(repo_dir.join("file.txt"), format!("{i}\n")).expect("write file");
            runner
                .run_git(repo_dir, GitRunMode::Mutation, ["add", "file.txt"])
                .expect("git add");
            runner
                .run_git(
                    repo_dir,
                    GitRunMode::Mutation,
                    [
                        "-c",
                        "user.name=Canopy Test",
                        "-c",
                        "user.email=test@example.com",
                        "-c",
                        "core.hooksPath=/dev/null",
                        "-c",
                        "commit.gpgsign=false",
                        "commit",
                        "-m",
                        &format!("commit {i}"),
                    ],
                )
                .expect("git commit");
        }
    }

    #[test]
    fn graph_read_operations_work_for_open_session_and_reject_closed_session() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let registry = RepositoryRegistry::new();
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("create repo dir");
            init_and_commit(&runner, &repo_dir, 4);

            let session = registry
                .open(&runner, repo_dir)
                .await
                .expect("open repository");

            let runner_one = Arc::clone(&runner);
            let snapshot = registry
                .run_read_operation(&session.id, move |repo_path| {
                    read_graph_snapshot(&runner_one, &repo_path, Some(2))
                })
                .await
                .expect("read snapshot");

            assert!(matches!(snapshot.refs.head, HeadState::Branch { .. }));
            assert_eq!(snapshot.history.commits.len(), 2);
            assert!(snapshot.history.has_more);
            assert_eq!(snapshot.history.next_offset, Some(2));

            let runner_two = Arc::clone(&runner);
            let page2 = registry
                .run_read_operation(&session.id, move |repo_path| {
                    read_history_page_for_repo(&runner_two, &repo_path, 2, Some(2))
                })
                .await
                .expect("read second page");
            assert_eq!(page2.commits.len(), 2);
            assert!(!page2.has_more);
            assert_eq!(page2.next_offset, None);

            registry.close(&session.id).expect("close session");

            let runner_three = Arc::clone(&runner);
            let err = registry
                .run_read_operation(&session.id, move |repo_path| {
                    read_graph_snapshot(&runner_three, &repo_path, None)
                })
                .await
                .expect_err("closed session must fail");
            assert!(err.message.contains("is not open"));
        });
    }
}
