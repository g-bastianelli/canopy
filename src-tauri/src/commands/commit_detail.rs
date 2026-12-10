use tauri::State;

use crate::commands::BackendState;
use crate::git::commit_detail::{CommitDetail, read_commit_detail};
use crate::git::diff::{FileDiff, read_commit_file_diff};
use crate::git::error::CommandError;
use crate::repositories::registry::RepositoryId;

/// Returns full metadata and first-parent changed files for one commit
/// (AC-012, AC-085, AC-095).
#[tauri::command]
pub(crate) async fn get_commit_detail(
    repository_id: RepositoryId,
    commit_hash: String,
    state: State<'_, BackendState>,
) -> Result<CommitDetail, CommandError> {
    let runner = state.runner().await?;
    state
        .repositories()
        .run_read_operation(&repository_id, move |repo_path| {
            read_commit_detail(&runner, &repo_path, &commit_hash)
        })
        .await
}

/// Returns the structured unified diff (or binary marker) for one file in a
/// commit (AC-013, AC-014, AC-085, AC-095).
#[tauri::command]
pub(crate) async fn get_commit_file_diff(
    repository_id: RepositoryId,
    commit_hash: String,
    path_bytes: Vec<u8>,
    old_path_bytes: Option<Vec<u8>>,
    state: State<'_, BackendState>,
) -> Result<FileDiff, CommandError> {
    let runner = state.runner().await?;
    state
        .repositories()
        .run_read_operation(&repository_id, move |repo_path| {
            read_commit_file_diff(
                &runner,
                &repo_path,
                &commit_hash,
                &path_bytes,
                old_path_bytes.as_deref(),
            )
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::commit_detail::FileChangeStatus;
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

    fn init_single_commit(runner: &ProcessRunner, repo_dir: &Path) -> String {
        runner
            .run_git(repo_dir, GitRunMode::Mutation, ["init", "-b", "main"])
            .expect("git init");
        fs::write(repo_dir.join("hello.txt"), "world\n").expect("write hello");
        runner
            .run_git(repo_dir, GitRunMode::Mutation, ["add", "hello.txt"])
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
                    "initial commit",
                ],
            )
            .expect("git commit");
        let rev = runner
            .run_git(repo_dir, GitRunMode::Read, ["rev-parse", "HEAD"])
            .expect("rev-parse");
        String::from_utf8_lossy(&rev.stdout).trim().to_owned()
    }

    #[test]
    fn commit_detail_read_operations_succeed_for_open_session_and_reject_closed_session() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let registry = RepositoryRegistry::new();
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("create repo");
            let commit_hash = init_single_commit(&runner, &repo_dir);

            let session = registry
                .open(&runner, repo_dir)
                .await
                .expect("open session");

            let runner_one = Arc::clone(&runner);
            let hash_one = commit_hash.clone();
            let detail = registry
                .run_read_operation(&session.id, move |repo_path| {
                    read_commit_detail(&runner_one, &repo_path, &hash_one)
                })
                .await
                .expect("read commit detail");
            assert_eq!(detail.hash, commit_hash);
            assert_eq!(detail.files.len(), 1);
            assert_eq!(detail.files[0].status, FileChangeStatus::Added);

            let runner_two = Arc::clone(&runner);
            let hash_two = commit_hash.clone();
            let diff = registry
                .run_read_operation(&session.id, move |repo_path| {
                    read_commit_file_diff(&runner_two, &repo_path, &hash_two, b"hello.txt", None)
                })
                .await
                .expect("read commit file diff");
            assert_eq!(diff.path, "hello.txt");
            assert_eq!(diff.hunks.len(), 1);

            registry.close(&session.id).expect("close session");

            let runner_three = Arc::clone(&runner);
            let err = registry
                .run_read_operation(&session.id, move |repo_path| {
                    read_commit_detail(&runner_three, &repo_path, &commit_hash)
                })
                .await
                .expect_err("closed session must fail");
            assert!(err.message.contains("is not open"));
        });
    }
}
