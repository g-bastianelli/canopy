mod commands;
mod git;
mod github;
pub mod ipc_bindings;
mod menu;
mod paradev;
mod repositories;
mod shell_env;
mod updater;

use std::sync::Arc;
use tauri::{Emitter, Manager};

fn configure_worktree_profile(context: &mut tauri::Context<tauri::Wry>) {
    if tauri::is_dev()
        && let Some((_, worktree)) = context.config().identifier.rsplit_once(".dev-")
        && let Ok(profile) = <[u8; 16]>::try_from(worktree.as_bytes())
    {
        // Keep WebKit data per worktree across reloads and restarts.
        for window in &mut context.config_mut().app.windows {
            window.profile_identifier.get_or_insert(profile);
        }
    }
}

fn setup_backend_state(app: &tauri::App) {
    let log_dir = app.path().app_log_dir().ok();
    let backend_state = app.state::<commands::BackendState>();
    match app.path().app_data_dir() {
        Ok(data_dir) => backend_state.configure_tab_persistence(data_dir.join("tabs.json")),
        Err(error) => backend_state.set_tab_persistence_unavailable(format!(
            "Failed to resolve application data directory for tab persistence: {error}"
        )),
    }
    backend_state.configure_event_sink(Arc::new(repositories::events::TauriEventSink::new(
        app.handle().clone(),
    )));
    backend_state.start_startup_detection(log_dir);
    updater::request_check(app.handle().clone(), false);
}

fn handle_menu_event(app: &tauri::AppHandle, event: &tauri::menu::MenuEvent) {
    let id = event.id();
    if id == menu::CHECK_FOR_UPDATES_MENU_ID {
        updater::request_check(app.clone(), true);
    } else if id == menu::OPEN_REPOSITORY_MENU_ID {
        let _ = app.emit(menu::MENU_OPEN_REPOSITORY_EVENT, ());
    } else if id == menu::CLOSE_TAB_MENU_ID {
        let _ = app.emit(menu::MENU_CLOSE_TAB_EVENT, ());
    }
}

fn configure_base_builder(
    context: &tauri::Context<tauri::Wry>,
    backend: commands::BackendState,
) -> tauri::Builder<tauri::Wry> {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(updater::UpdaterStore::default())
        .manage(backend)
        .menu(menu::build)
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                let _ = webview
                    .app_handle()
                    .state::<commands::BackendState>()
                    .tabs()
                    .advance_selection_session();
            }
        })
        .on_menu_event(|app, event| {
            handle_menu_event(app, &event);
        })
        .setup(|app| {
            setup_backend_state(app);
            Ok(())
        });

    let builder = if updater::is_plugin_configured(context.config().plugins.0.get("updater")) {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        builder
    };

    #[cfg(all(feature = "macos-smoke", target_os = "macos", debug_assertions))]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());

    builder
}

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
    configure_worktree_profile(&mut context);

    let backend = commands::BackendState::new_pending();
    let builder =
        configure_base_builder(&context, backend).invoke_handler(tauri::generate_handler![
            updater::get_update_status,
            updater::check_for_update,
            updater::install_update,
            updater::dismiss_update,
            commands::environment::get_executables,
            commands::repositories::open_repository,
            commands::repositories::close_repository,
            commands::repositories::list_repositories,
            commands::tabs::get_selection_session,
            commands::tabs::restore_tabs,
            commands::tabs::open_tab,
            commands::tabs::close_tab,
            commands::tabs::set_active_tab,
            commands::tabs::get_running_operations,
            commands::graph::get_graph_snapshot,
            commands::graph::get_graph_history_page,
            commands::commit_detail::get_commit_detail,
            commands::commit_detail::get_commit_file_diff,
            commands::working_copy::get_working_copy_status,
            commands::working_copy::discard_unstaged_changes,
            commands::working_copy::get_working_copy_file_diff,
            commands::working_copy::stage_file,
            commands::working_copy::unstage_file,
            commands::working_copy::stage_lines,
            commands::working_copy::unstage_lines,
            commands::stashes::create_stash,
            commands::stashes::apply_stash,
            commands::stashes::pop_stash,
            commands::stashes::drop_stash,
            commands::stashes::abort_stash_apply,
            commands::conflicts::get_conflict_file,
            commands::conflicts::resolve_conflict_file,
            commands::operations::continue_operation,
            commands::operations::skip_operation,
            commands::operations::abort_operation,
            commands::history_changes::merge_branch,
            commands::history_changes::inspect_rebase,
            commands::history_changes::rebase_current_branch,
            commands::history_changes::cherry_pick_commit,
            commands::history_changes::inspect_interactive_rebase,
            commands::history_changes::start_interactive_rebase,
            commands::worktrees::open_worktree,
            commands::branches::validate_new_branch_name,
            commands::branches::create_branch,
            commands::branches::inspect_local_branch_delete,
            commands::branches::delete_local_branch,
            commands::branches::delete_worktree_and_branch,
            commands::branches::inspect_remote_branch_delete,
            commands::branches::delete_remote_branch,
            commands::branches::checkout_branch,
            commands::branches::stash_and_switch,
            commands::commit::get_amend_context,
            commands::commit::create_commit,
            commands::sync::fetch_all,
            commands::sync::pull_current_branch,
            commands::sync::get_pull_target,
            commands::sync::get_pull_targets,
            commands::sync::push_current_branch,
            commands::sync::get_push_target,
            commands::sync::get_push_targets,
            commands::sync::get_auto_fetch_statuses,
            commands::sync::get_latest_sync_triggers,
            commands::pull_requests::get_pull_requests,
        ]);

    let app = builder
        .build(context)
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            let backend = app_handle.state::<commands::BackendState>();
            backend.repositories().shutdown();
            tauri::async_runtime::block_on(backend.tabs().flush());
        }
    });
}
