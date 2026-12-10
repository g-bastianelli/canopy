use tauri::menu::{
    AboutMetadata, HELP_SUBMENU_ID, Menu, MenuItem, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID,
};
use tauri::{AppHandle, Runtime};

pub(crate) const CHECK_FOR_UPDATES_MENU_ID: &str = "canopy.check_for_updates";
pub(crate) const OPEN_REPOSITORY_MENU_ID: &str = "canopy.open_repository";
pub(crate) const CLOSE_TAB_MENU_ID: &str = "canopy.close_tab";

pub const MENU_OPEN_REPOSITORY_EVENT: &str = "canopy://menu-open-repository";
pub const MENU_CLOSE_TAB_EVENT: &str = "canopy://menu-close-tab";

pub(crate) fn build<R: Runtime>(app_handle: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let pkg_info = app_handle.package_info();
    let config = app_handle.config();
    let about_metadata = AboutMetadata {
        name: Some(pkg_info.name.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };

    #[cfg(target_os = "macos")]
    let app_submenu = build_app_submenu(app_handle, &pkg_info.name, &about_metadata)?;
    let file_submenu = build_file_submenu(app_handle)?;
    let edit_submenu = build_edit_submenu(app_handle)?;
    #[cfg(target_os = "macos")]
    let view_submenu = Submenu::with_items(
        app_handle,
        "View",
        true,
        &[&PredefinedMenuItem::fullscreen(app_handle, None)?],
    )?;

    // Omit `PredefinedMenuItem::close_window` so Cmd+W closes the active tab
    // instead of closing the single application window.
    let window_submenu = Submenu::with_id_and_items(
        app_handle,
        WINDOW_SUBMENU_ID,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app_handle, None)?,
            &PredefinedMenuItem::maximize(app_handle, None)?,
        ],
    )?;

    let help_submenu = Submenu::with_id_and_items(
        app_handle,
        HELP_SUBMENU_ID,
        "Help",
        true,
        &[
            #[cfg(not(target_os = "macos"))]
            &PredefinedMenuItem::about(app_handle, None, Some(about_metadata))?,
        ],
    )?;

    Menu::with_items(
        app_handle,
        &[
            #[cfg(target_os = "macos")]
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            #[cfg(target_os = "macos")]
            &view_submenu,
            &window_submenu,
            &help_submenu,
        ],
    )
}

#[cfg(target_os = "macos")]
fn build_app_submenu<R: Runtime>(
    app_handle: &AppHandle<R>,
    app_name: &str,
    about_metadata: &AboutMetadata<'_>,
) -> tauri::Result<Submenu<R>> {
    let check_for_updates = MenuItem::with_id(
        app_handle,
        CHECK_FOR_UPDATES_MENU_ID,
        "Check for Updates\u{2026}",
        true,
        None::<&str>,
    )?;
    Submenu::with_items(
        app_handle,
        app_name,
        true,
        &[
            &PredefinedMenuItem::about(app_handle, None, Some(about_metadata.clone()))?,
            &check_for_updates,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::services(app_handle, None)?,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::hide(app_handle, None)?,
            &PredefinedMenuItem::hide_others(app_handle, None)?,
            &PredefinedMenuItem::show_all(app_handle, None)?,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::quit(app_handle, None)?,
        ],
    )
}

fn build_file_submenu<R: Runtime>(app_handle: &AppHandle<R>) -> tauri::Result<Submenu<R>> {
    let open_repository = MenuItem::with_id(
        app_handle,
        OPEN_REPOSITORY_MENU_ID,
        "Open Repository\u{2026}",
        true,
        Some("CmdOrCtrl+O"),
    )?;
    let close_tab = MenuItem::with_id(
        app_handle,
        CLOSE_TAB_MENU_ID,
        "Close Tab",
        true,
        Some("CmdOrCtrl+W"),
    )?;
    Submenu::with_items(
        app_handle,
        "File",
        true,
        &[
            &open_repository,
            &PredefinedMenuItem::separator(app_handle)?,
            &close_tab,
            #[cfg(not(target_os = "macos"))]
            &PredefinedMenuItem::quit(app_handle, None)?,
        ],
    )
}

fn build_edit_submenu<R: Runtime>(app_handle: &AppHandle<R>) -> tauri::Result<Submenu<R>> {
    Submenu::with_items(
        app_handle,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app_handle, None)?,
            &PredefinedMenuItem::redo(app_handle, None)?,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::cut(app_handle, None)?,
            &PredefinedMenuItem::copy(app_handle, None)?,
            &PredefinedMenuItem::paste(app_handle, None)?,
            &PredefinedMenuItem::select_all(app_handle, None)?,
        ],
    )
}
