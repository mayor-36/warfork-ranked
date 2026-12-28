import process from "node:process";
import { URL } from "node:url";
import {
  defineConfig,
  passthroughImageService,
  sessionDrivers,
} from "astro/config";
import node from "@astrojs/node";
import tailwindcss from "@tailwindcss/vite";

function buildAllowedDomains() {
  const hostnames = new Set(["localhost", "127.0.0.1"]);

  const rawDomain = (process.env.PUBLIC_SITE_DOMAIN ?? "").trim().toLowerCase();
  if (rawDomain && !rawDomain.startsWith("your") && !rawDomain.includes("/")) {
    hostnames.add(rawDomain);
  }

  const rawUrl = (process.env.PUBLIC_SITE_URL ?? "").trim();
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname && !parsed.hostname.startsWith("your")) {
        hostnames.add(parsed.hostname.toLowerCase());
      }
    } catch {
      // ignore invalid build-time URL
    }
  }

  if (hostnames.size === 2) {
    hostnames.add("warforkranked.com");
  }

  return [...hostnames].map((hostname) => ({ hostname }));
}

export default defineConfig({
  output: "server",
  markdown: {
    syntaxHighlight: false,
  },
  // Origin/Referer + per-session CSRF token checks are enforced in middleware & admin handlers
  // anchored strictly to PUBLIC_SITE_URL rather than forwarded Host headers.
  // `allowedDomains` validates Host / X-Forwarded-Host so Astro resolves `clientAddress`
  // from Caddy's X-Forwarded-For fallback when CF-Connecting-IP is absent.
  security: {
    checkOrigin: false,
    allowedDomains: buildAllowedDomains(),
  },
  adapter: node({
    mode: "standalone",
  }),
  // Warfork Ranked manages sessions directly in PostgreSQL (`admin_sessions`, `player_sessions`);
  // use an in-memory Astro session driver so `@astrojs/node` never writes to the read-only container rootfs.
  session: {
    driver: sessionDrivers.memory(),
  },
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
