import type { APIRoute } from "astro";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { requireAdminAuth } from "../../../lib/admin/session.js";

function findCommunityKitPath(): string | null {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    "/app/dist/community-kit/warfork-ranked-community-kit.tar.gz",
    resolve(
      process.cwd(),
      "dist/community-kit/warfork-ranked-community-kit.tar.gz",
    ),
    resolve(
      process.cwd(),
      "../../dist/community-kit/warfork-ranked-community-kit.tar.gz",
    ),
    resolve(
      currentDir,
      "../../../../../../dist/community-kit/warfork-ranked-community-kit.tar.gz",
    ),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export const GET: APIRoute = async (context) => {
  const auth = await requireAdminAuth(context, "servers:manage");
  if (!auth.ok) {
    return new Response(auth.reason, { status: auth.status });
  }

  const kitPath = findCommunityKitPath();
  if (!kitPath) {
    return new Response(
      "Community server kit archive is not built yet. Run `pnpm kit:package` on the server.",
      {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      },
    );
  }

  const body = await readFile(kitPath);
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/gzip",
      "Content-Disposition":
        'attachment; filename="warfork-ranked-community-kit.tar.gz"',
      "Content-Length": String(body.byteLength),
      "Cache-Control": "no-store, private",
    },
  });
};
