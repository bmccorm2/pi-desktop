import { defineConfig } from "vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
// @ts-expect-error type error without @types/node package
import { execSync } from "node:child_process";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
// Build stamp shown in the sidebar footer: commit hash (+ "*" if uncommitted changes) and build time.
const sh = (cmd: string) => { try { return execSync(cmd).toString().trim(); } catch { return ""; } };
const hash = (sh("git rev-parse --short HEAD") || "nogit") + (sh("git status --porcelain") ? "*" : "");
const d = new Date();
const p2 = (n: number) => String(n).padStart(2, "0");
const BUILD = `${hash} ${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;

export default defineConfig(() => ({
  define: { __BUILD__: JSON.stringify(BUILD) },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1430,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1431,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
