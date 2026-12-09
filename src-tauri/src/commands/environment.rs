use tauri::State;

use crate::commands::BackendState;
use crate::shell_env::ExecutablesInfo;

/// Returns the paths to `git`, `gh` and `paradev` resolved at startup.
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri passes managed state arguments by value"
)]
pub(crate) fn get_executables(state: State<'_, BackendState>) -> ExecutablesInfo {
    state.runner().shell_env().info()
}
