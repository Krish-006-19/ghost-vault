import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:6060",
      "/s": "http://127.0.0.1:6060",
      "/ghost-sync": {
        target: "http://127.0.0.1:6060",
        ws: true
      }
    }
  }
});
