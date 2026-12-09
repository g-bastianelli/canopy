pub mod environment;
pub mod repositories;

use std::sync::Arc;

use crate::git::runner::ProcessRunner;
use crate::repositories::registry::RepositoryRegistry;
use crate::shell_env::ShellEnv;

/// Managed Tauri state shared across all backend commands.
pub(crate) struct BackendState {
    runner: Arc<ProcessRunner>,
    repositories: Arc<RepositoryRegistry>,
}

impl BackendState {
    pub(crate) fn new(shell_env: ShellEnv) -> Self {
        Self {
            runner: Arc::new(ProcessRunner::new(Arc::new(shell_env))),
            repositories: Arc::new(RepositoryRegistry::new()),
        }
    }

    pub(crate) fn runner(&self) -> &Arc<ProcessRunner> {
        &self.runner
    }

    pub(crate) fn repositories(&self) -> &Arc<RepositoryRegistry> {
        &self.repositories
    }
}
