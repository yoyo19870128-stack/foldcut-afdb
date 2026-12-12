import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: [react(), cloudflare()],
  server: {
    strictPort: true,
    fs: { deny: [".env", ".env.*", "**/.git/**", "**/.dev.vars*", "**/.wrangler/**"] },
  },
});
