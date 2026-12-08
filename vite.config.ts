import { defineConfig } from "vite";

// Tauri needs a fixed port and prints Rust errors itself.
// See https://v2.tauri.app/start/frontend/vite/
export default defineConfig({
	// macOS 13.3 ships the WebKit engine used by Safari 16.4.
	build: { target: "safari16.4" },
	clearScreen: false,
	server: {
		port: 1420,
		strictPort: true,
		watch: { ignored: ["**/src-tauri/**"] },
	},
});
