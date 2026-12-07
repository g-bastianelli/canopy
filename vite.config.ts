import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Tauri needs a fixed port and prints Rust errors itself.
// See https://v2.tauri.app/start/frontend/vite/
export default defineConfig({
	plugins: [react()],
	clearScreen: false,
	server: {
		port: 1420,
		strictPort: true,
		watch: { ignored: ["**/src-tauri/**"] },
	},
});
