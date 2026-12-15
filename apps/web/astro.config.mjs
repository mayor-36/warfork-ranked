import { defineConfig, passthroughImageService } from "astro/config";
import node from "@astrojs/node";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  output: "server",
  // Origin/Referer + per-session CSRF token checks are enforced in middleware & admin handlers
  // anchored strictly to PUBLIC_SITE_URL rather than forwarded Host headers.
  security: {
    checkOrigin: false,
  },
  adapter: node({
    mode: "standalone",
  }),
  image: {
    service: passthroughImageService(),
  },
  build: {
    inlineStylesheets: "never",
  },
  vite: {
    plugins: [tailwindcss()],
    ssr: {
      noExternal: ["@warfork-ranked/shared"],
    },
  },
});
