import { defineConfig } from "vite";

// Tauri needs a fixed port and prints Rust errors itself.
// See https://v2.tauri.app/start/frontend/vite/
export default defineConfig({
	// Match the WebKit engine shipped with the minimum macOS version.
	build: { target: "safari26" },
	clearScreen: false,
	server: {
		port: 1420,
		strictPort: true,
		watch: { ignored: ["**/src-tauri/**"] },
	},
});
