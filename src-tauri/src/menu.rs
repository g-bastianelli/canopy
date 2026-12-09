use tauri::menu::{Menu, MenuItem, MenuItemKind};
use tauri::{AppHandle, Runtime};

pub(crate) const CHECK_FOR_UPDATES_MENU_ID: &str = "canopy.check_for_updates";

pub(crate) fn build<R: Runtime>(app_handle: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app_handle)?;
    // On macOS the first submenu is the application menu, and About always opens it.
    if let Some(app_menu) = menu.items()?.first().and_then(MenuItemKind::as_submenu) {
        app_menu.insert(
            &MenuItem::with_id(
                app_handle,
                CHECK_FOR_UPDATES_MENU_ID,
                "Check for Updates\u{2026}",
                true,
                None::<&str>,
            )?,
            1,
        )?;
    }
    Ok(menu)
}
