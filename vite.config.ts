import { defineConfig } from "vite";

// Which copy of the manager to build (src/core/edition.ts, SPEC 12). The Rust
// side reads the same variable (src-tauri/src/edition.rs).
const edition = process.env.SF_EDITION ?? "next";
if (edition !== "next" && edition !== "live") throw new Error(`SF_EDITION must be next or live, not ${edition}`);

// Tauri expects a fixed dev port and no screen clearing.
export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    // Don't watch the Rust side: cargo writes (and Windows locks) thousands of
    // files under src-tauri/target while it builds.
    watch: { ignored: ["**/src-tauri/**"] },
  },
  define: { __SF_EDITION__: JSON.stringify(edition) },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: { target: "es2022", outDir: "dist" },
  test: { include: ["tests/**/*.test.ts"] },
} as Parameters<typeof defineConfig>[0]);
