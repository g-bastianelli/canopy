/// Starts the Canopy desktop app and blocks until it exits.
///
/// # Panics
///
/// Panics if the Tauri runtime fails to start, for example when the
/// window system is unavailable.
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
