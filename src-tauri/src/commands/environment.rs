use tauri::State;

use crate::commands::BackendState;
use crate::git::error::CommandError;
use crate::shell_env::ExecutablesInfo;

/// Returns the paths to `git`, `gh` and `paradev` resolved at startup.
#[tauri::command]
pub(crate) async fn get_executables(
    state: State<'_, BackendState>,
) -> Result<ExecutablesInfo, CommandError> {
    let runner = state.runner().await?;
    Ok(runner.shell_env().info())
}
