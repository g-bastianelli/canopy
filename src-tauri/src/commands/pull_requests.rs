use std::sync::Arc;

use tauri::State;

use crate::commands::BackendState;
use crate::git::error::CommandError;
use crate::git::runner::ProcessRunner;
use crate::github::{self, PullRequestLookupResult};
use crate::repositories::registry::{RepositoryId, RepositoryRegistry};

pub(crate) async fn get_pull_requests_inner(
    runner: &Arc<ProcessRunner>,
    repositories: &Arc<RepositoryRegistry>,
    repository_id: &RepositoryId,
) -> Result<PullRequestLookupResult, CommandError> {
    let runner = Arc::clone(runner);
    repositories
        .run_read_operation(repository_id, move |repo_path| {
            github::lookup_pull_requests(&runner, &repo_path)
        })
        .await
}

/// Looks up GitHub pull requests for the repository's branch refs through `gh`
/// without taking the per-repository mutation lock (D1, AC-047, AC-049, AC-050).
#[tauri::command]
pub(crate) async fn get_pull_requests(
    repository_id: RepositoryId,
    state: State<'_, BackendState>,
) -> Result<PullRequestLookupResult, CommandError> {
    let runner = state.runner().await?;
    get_pull_requests_inner(&runner, state.repositories(), &repository_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::GitRunMode;
    use crate::shell_env::{ExecutableKind, PathSource, ResolvedExecutables, ShellEnv};
    use std::ffi::OsString;
    use std::fs;
    use std::path::PathBuf;
    use tempfile::TempDir;

    fn real_git_path() -> PathBuf {
        let env = ShellEnv::detect();
        env.executable(ExecutableKind::Git)
            .expect("git required for test")
            .to_path_buf()
    }

    #[test]
    fn get_pull_requests_runs_as_read_operation_on_open_repository() {
        tauri::async_runtime::block_on(async {
            let temp = TempDir::new().expect("temp dir");
            let repo_dir = temp.path().join("repo");
            fs::create_dir_all(&repo_dir).expect("mkdir");

            let env = ShellEnv::with_executables(
                OsString::from("/usr/bin:/bin"),
                PathSource::LoginShell,
                ResolvedExecutables {
                    git: Some(real_git_path()),
                    gh: None,
                    paradev: None,
                },
            );
            let runner = Arc::new(ProcessRunner::new(Arc::new(env)));
            runner
                .run_git(&repo_dir, GitRunMode::Mutation, ["init", "-b", "main"])
                .expect("git init");

            let registry = Arc::new(RepositoryRegistry::new());
            let session = registry.open(&runner, repo_dir).await.expect("open repo");

            let result = get_pull_requests_inner(&runner, &registry, &session.id)
                .await
                .expect("get pull requests");
            assert_eq!(result, PullRequestLookupResult::NoGitHubRemote);
        });
    }
}
