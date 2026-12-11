use tauri::State;

use crate::commands::BackendState;
use crate::git::error::CommandError;
use crate::git::status::{WorkingCopyStatus, read_working_copy_status};
use crate::repositories::registry::RepositoryId;

/// Returns staged/unstaged working-copy entries, unique changed file count, and
/// any active merge/rebase/cherry-pick operation for an open repository session.
#[tauri::command]
pub(crate) async fn get_working_copy_status(
    repository_id: RepositoryId,
    state: State<'_, BackendState>,
) -> Result<WorkingCopyStatus, CommandError> {
    let runner = state.runner().await?;
    state
        .repositories()
        .run_read_operation(&repository_id, move |repo_path| {
            read_working_copy_status(&runner, &repo_path)
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::{GitRunMode, ProcessRunner};
    use crate::git::status::{RepositoryOperation, WorkingCopyChangeType, WorkingCopySide};
    use crate::repositories::registry::RepositoryRegistry;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::fs;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn real_git_runner() -> Arc<ProcessRunner> {
        let env = ShellEnv::detect();
        assert!(env.executable(ExecutableKind::Git).is_some());
        Arc::new(ProcessRunner::new(Arc::new(env)))
    }

    #[test]
    fn working_copy_status_reads_open_session_and_rejects_closed_session() {
        tauri::async_runtime::block_on(async {
            let runner = real_git_runner();
            let registry = RepositoryRegistry::new();
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("create repo dir");
            runner
                .run_git(&repo_dir, GitRunMode::Mutation, ["init", "-b", "main"])
                .expect("git init");
            fs::write(repo_dir.join("note.txt"), "hello\n").expect("write note");

            let session = registry
                .open(&runner, repo_dir)
                .await
                .expect("open session");

            let runner_read = Arc::clone(&runner);
            let status = registry
                .run_read_operation(&session.id, move |repo_path| {
                    read_working_copy_status(&runner_read, &repo_path)
                })
                .await
                .expect("read working copy status");

            assert_eq!(status.operation, RepositoryOperation::None);
            assert_eq!(status.changed_file_count, 1);
            assert_eq!(status.entries.len(), 1);
            assert_eq!(status.entries[0].path, "note.txt");
            assert_eq!(status.entries[0].side, WorkingCopySide::Unstaged);
            assert_eq!(
                status.entries[0].change_type,
                WorkingCopyChangeType::Untracked
            );

            registry.close(&session.id).expect("close session");

            let runner_closed = Arc::clone(&runner);
            let err = registry
                .run_read_operation(&session.id, move |repo_path| {
                    read_working_copy_status(&runner_closed, &repo_path)
                })
                .await
                .expect_err("closed session must fail");
            assert!(err.message.contains("is not open"));
        });
    }
}
