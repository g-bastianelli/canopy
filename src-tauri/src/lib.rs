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
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
