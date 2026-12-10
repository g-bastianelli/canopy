mod commands;
mod git;
pub mod ipc_bindings;
mod menu;
mod repositories;
mod shell_env;
mod updater;

use tauri::Manager;

/// Starts the Canopy desktop app and blocks until it exits.
///
/// # Panics
///
/// Panics if the Tauri runtime fails to start, for example when the
/// window system is unavailable.
#[expect(
    clippy::expect_used,
    reason = "fatal startup failure when the Tauri runtime cannot initialize"
)]
pub fn run() {
    let mut context = tauri::generate_context!();
    if tauri::is_dev()
        && let Some((_, worktree)) = context.config().identifier.rsplit_once(".dev-")
        && let Ok(profile) = <[u8; 16]>::try_from(worktree.as_bytes())
    {
        // Keep WebKit data per worktree across reloads and restarts.
        for window in &mut context.config_mut().app.windows {
            window.profile_identifier.get_or_insert(profile);
        }
    }

    let backend = commands::BackendState::new_pending();

    let builder = tauri::Builder::default()
        .manage(updater::UpdaterStore::default())
        .manage(backend)
        .menu(menu::build)
        .on_menu_event(|app, event| {
            if event.id() == menu::CHECK_FOR_UPDATES_MENU_ID {
                updater::request_check(app.clone(), true);
            }
        })
        .setup(move |app| {
            let log_dir = app.path().app_log_dir().ok();
            app.state::<commands::BackendState>()
                .start_startup_detection(log_dir);
            updater::request_check(app.handle().clone(), false);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            updater::get_update_status,
            updater::check_for_update,
            updater::install_update,
            updater::dismiss_update,
            commands::environment::get_executables,
            commands::repositories::open_repository,
            commands::repositories::close_repository,
            commands::repositories::list_repositories,
            commands::graph::get_graph_snapshot,
            commands::graph::get_graph_history_page,
        ]);

    let builder = if updater::is_plugin_configured(context.config().plugins.0.get("updater")) {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        builder
    };

    #[cfg(all(feature = "macos-smoke", target_os = "macos", debug_assertions))]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());

    builder
        .run(context)
        .expect("error while running tauri application");
}
