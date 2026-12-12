import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In dev the page is served by Vite and the data by the API, so the three data
// paths go to the API and everything else stays here.
const api = process.env.BAILEY_API_ORIGIN ?? "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "/v1": { target: api, changeOrigin: true },
      "/limits/data": { target: api, changeOrigin: true },
      "/limits": {
        target: api,
        changeOrigin: true,
        // The page itself is Vite's; only the save is the API's.
        bypass: (request) => (request.method === "GET" ? request.url : undefined),
      },
    },
  },
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  build: { outDir: "dist", assetsDir: "assets" },
});
