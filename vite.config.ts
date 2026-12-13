import path from "node:path";
import { emoteDefines } from "./scripts/emote-catalog";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  define: emoteDefines,
  base: "/assets/www/",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
  optimizeDeps: { entries: ["index.html"] },
  server: { watch: { ignored: ["**/android/**", "**/artifacts/**"] } },
  build: {
    outDir: "android/app/src/main/assets/www",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        manualChunks: undefined,
      },
    },
  },
});
