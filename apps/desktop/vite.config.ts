import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

export default defineConfig({
  plugins: [solid()],
  clearScreen: false,
  server: { host: "127.0.0.1", port: 3310, strictPort: true },
  build: {
    target: ["es2022", "safari16"],
    rollupOptions: {
      input: ["index.html", "a2ui.html"],
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          if (/\/node_modules\/kubai-icons(?:-solid)?\//u.test(id)) return "icons";
        },
      },
    },
  },
});
