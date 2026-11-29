import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import path from "node:path";
// Tauri-aware Vite config. Tauri injects TAURI_DEV_HOST when targeting
// mobile / remote dev; for desktop the defaults are fine.
var host = process.env.TAURI_DEV_HOST;
export default defineConfig({
    plugins: [
        react(),
        // y-webrtc → simple-peer references Node globals (global / Buffer / process /
        // stream) that don't exist in the WebView. Polyfill them or peer connections
        // throw at runtime.
        nodePolyfills({ globals: { Buffer: true, global: true, process: true } }),
    ],
    resolve: {
        alias: {
            "@": path.resolve(__dirname, "src"),
        },
    },
    // false here, true in vite.web.config: browser-only code (the ffmpeg.wasm
    // export and its 32 MB core) is dropped from the desktop bundle.
    define: { __WEB_BUILD__: "false" },
    // ffmpeg.wasm starts its own worker; pre-bundling breaks that worker's URL.
    optimizeDeps: { exclude: ["@ffmpeg/ffmpeg", "@ffmpeg/util"] },
    // Prevent Vite from obscuring Rust errors in the terminal
    clearScreen: false,
    server: {
        port: 5173,
        strictPort: true,
        host: host || false,
        hmr: host
            ? { protocol: "ws", host: host, port: 5174 }
            : undefined,
        watch: {
            // Don't watch the Rust side
            ignored: ["**/src-tauri/**"],
        },
    },
});
