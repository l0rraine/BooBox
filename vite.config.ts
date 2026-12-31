import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath, URL } from "node:url";

const host = process.env.TAURI_DEV_HOST;
const skill = readFileSync(new URL("./skills/boobox-source-repair/SKILL.md", import.meta.url), "utf8");
const metadata = skill.split(/^---\s*$/m)[1]?.match(/^metadata:\s*\r?\n((?:[ \t]+[^\n]*\n?)+)/m)?.[1];
const repairVersion = metadata?.match(/^\s*version:\s*["']?(\d+\.\d+\.\d+)["']?\s*$/m)?.[1];
if (!repairVersion) throw new Error("无法读取 boobox-source-repair 的 metadata.version");

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: { __REPAIR_SKILL_VERSION__: JSON.stringify(repairVersion) },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});