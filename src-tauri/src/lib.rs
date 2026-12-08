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
    let builder = tauri::Builder::default();
    #[cfg(all(feature = "macos-smoke", target_os = "macos", debug_assertions))]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());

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

    builder
        .run(context)
        .expect("error while running tauri application");
}
