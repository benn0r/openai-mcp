import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The web app lives in web/ and is built into dist/web, which the server serves under /app (see
// src/web-paths.ts). `npm run dev:web` proxies the API, sign-in and media routes to a server on :8080.
export default defineConfig({
  root: "web",
  base: "/app/",
  plugins: [react()],
  build: { outDir: "../dist/web", emptyOutDir: true, sourcemap: false },
  server: {
    port: 5173,
    proxy: Object.fromEntries(
      ["/api", "/media", "/app/login", "/app/logout", "/app/auth", "/app/oauth", "/app/static"].map((path) => [
        path,
        "http://localhost:8080",
      ]),
    ),
  },
});
