import { defineConfig } from "vite";
import { localDashboard } from "./local-dashboard.ts";

export default defineConfig({
  base: "/dEcoFlow/",
  plugins: [localDashboard()],
  server: { fs: { deny: ["**/config/**", ".env", ".env.*", "*.{crt,pem}", "**/.git/**"] } },
  preview: { host: "127.0.0.1", port: 4173, strictPort: true, headers: { "X-Frame-Options": "DENY" } },
  publicDir: false,
  envDir: false,
  build: { sourcemap: false },
});
