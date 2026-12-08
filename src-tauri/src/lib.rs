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
    if tauri::is_dev() {
        // Isolate WebKit storage without overriding the window list that Tauri reloads.
        for window in &mut context.config_mut().app.windows {
            window.incognito = true;
        }
    }

    builder
        .run(context)
        .expect("error while running tauri application");
}
