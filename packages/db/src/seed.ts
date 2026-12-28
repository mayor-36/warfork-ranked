import { eq, sql } from "drizzle-orm";
import {
  DEFAULT_CLIP_RENDER_PRESET_CFG,
  DEFAULT_CLIP_RENDER_PRESET_DESCRIPTION,
  DEFAULT_CLIP_RENDER_PRESET_NAME,
  DEFAULT_CLIP_RENDER_PRESET_SLUG,
  normalizeRegionSlug,
} from "@warfork-ranked/shared";
import { createDb } from "./client.js";
import { isMainModule, loadWorkspaceEnv } from "./env.js";
import {
  clipRenderPresets,
  maps,
  servers,
  slurAllowlist,
  slurRules,
  type NewGameMap,
  type NewServer,
} from "./schema.js";
import {
  decodeDefaultSlurAllowlist,
  decodeDefaultSlurRules,
} from "./slurSeed.js";

export const STOCK_DUEL_MAPS: readonly NewGameMap[] = [
  { slug: "wfdm1", displayName: "flew over", isStock: true, gametypes: ["duel"] },
  { slug: "wfdm2", displayName: "dream on", isStock: true, gametypes: ["duel"] },
  {
    slug: "wfdm3",
    displayName: "deeper underground",
    isStock: true,
    gametypes: ["duel"],
  },
  {
    slug: "wfdm5",
    displayName: "viciious' lair",
    isStock: true,
    gametypes: ["duel"],
  },
  { slug: "wfdm6", displayName: "deeemsix", isStock: true, gametypes: ["duel"] },
  { slug: "wfdm10", displayName: "deflected", isStock: true, gametypes: ["duel"] },
  {
    slug: "wfdm11",
    displayName: "warehouse: c",
    isStock: true,
    gametypes: ["duel"],
  },
  { slug: "wfdm12", displayName: "courtyard", isStock: true, gametypes: ["duel"] },
  { slug: "36dm22", displayName: "36dm22", isStock: false, gametypes: ["duel"] },
  { slug: "36dm23", displayName: "36dm23", isStock: false, gametypes: ["duel"] },
  {
    slug: "acidwdm2",
    displayName: "unbalanced",
    isStock: false,
    gametypes: ["duel"],
  },
] as const;

function getPrimaryServerSeed(): NewServer {
  const rawPort = process.env.GAME_SERVER_UDP_PORT;
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : 44400;
  const udpPort =
    Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535
      ? parsedPort
      : 44400;

  const region =
    normalizeRegionSlug(process.env.GAME_SERVER_REGION) ?? "eu-west";

  const rawFingerprint = process.env.SFTP_HOST_KEY_FINGERPRINT?.trim();
  const sftpHostKeyFingerprint =
    rawFingerprint && rawFingerprint.startsWith("SHA256:")
      ? rawFingerprint
      : null;

  return {
    slug: process.env.GAME_SERVER_SLUG?.trim() || "eu-duel-1",
    name: process.env.GAME_SERVER_NAME?.trim() || "Warfork Ranked EU Duel #1",
    host: process.env.GAME_SERVER_HOST?.trim() || "your.gameserver.ip",
    udpPort,
    region,
    sftpEnabled: true,
    sftpBasePath:
      process.env.SFTP_BASE_PATH?.trim() ||
      "/home/warfork/.local/share/warfork-2.1/basewf",
    sftpHostKeyFingerprint,
    isActive: true,
  };
}

export const FIXTURE_NA_EAST_SERVER: NewServer = {
  slug: "na-east-1",
  name: "Warfork Ranked NA-East Duel #1",
  host: "na-east.example.invalid",
  udpPort: 44400,
  region: "na-east",
  sftpEnabled: false,
  sftpBasePath: null,
  isActive: false,
};

function isPlaceholderHost(host: string | undefined | null): boolean {
  if (!host) {
    return true;
  }
  const lower = host.trim().toLowerCase();
  return (
    lower.length === 0 ||
    lower.startsWith("your.") ||
    lower.startsWith("your_")
  );
}

export async function seedDatabase(databaseUrl?: string): Promise<void> {
  loadWorkspaceEnv();
  const { db, close } = createDb(databaseUrl, { statement_timeout: 30_000 });

  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '30000'`);

      // Normalize any legacy "EU" server region rows idempotently
      await tx
        .update(servers)
        .set({ region: "eu-west" })
        .where(eq(servers.region, "EU"));

      const primaryServer = getPrimaryServerSeed();

      await tx
        .insert(servers)
        .values(primaryServer)
        .onConflictDoNothing({ target: servers.slug });

      const isProduction =
        (process.env.NODE_ENV ?? "").trim().toLowerCase() === "production";
      if (!isProduction && isPlaceholderHost(process.env.GAME_SERVER_HOST)) {
        await tx
          .insert(servers)
          .values(FIXTURE_NA_EAST_SERVER)
          .onConflictDoNothing({ target: servers.slug });
      }

      await tx
        .insert(maps)
        .values([...STOCK_DUEL_MAPS])
        .onConflictDoNothing({ target: maps.slug });

      // Idempotently seed default slur rules & allowlist (never overwriting admin edits)
      const defaultRules = decodeDefaultSlurRules();
      if (defaultRules.length > 0) {
        await tx
          .insert(slurRules)
          .values(
            defaultRules.map((rule) => ({
              term: rule.term,
              normalizedTerm: rule.normalizedTerm,
              category: rule.category,
              matchMode: rule.matchMode,
              isActive: true,
              isSeeded: true,
            })),
          )
          .onConflictDoNothing({
            target: [slurRules.normalizedTerm, slurRules.matchMode],
          });
      }

      const defaultAllowlist = decodeDefaultSlurAllowlist();
      if (defaultAllowlist.length > 0) {
        await tx
          .insert(slurAllowlist)
          .values(
            defaultAllowlist.map((entry) => ({
              term: entry.term,
              normalizedTerm: entry.normalizedTerm,
              note: entry.note,
            })),
          )
          .onConflictDoNothing({
            target: slurAllowlist.normalizedTerm,
          });
      }

      // Idempotently seed default Phase 5 clip render preset without colliding with
      // clip_render_presets_single_default_uidx when admins replaced/deleted the built-in default.
      const existingDefault = await tx
        .select({ id: clipRenderPresets.id })
        .from(clipRenderPresets)
        .where(eq(clipRenderPresets.isDefault, true))
        .limit(1);

      await tx
        .insert(clipRenderPresets)
        .values({
          slug: DEFAULT_CLIP_RENDER_PRESET_SLUG,
          name: DEFAULT_CLIP_RENDER_PRESET_NAME,
          description: DEFAULT_CLIP_RENDER_PRESET_DESCRIPTION,
          cfgContent: DEFAULT_CLIP_RENDER_PRESET_CFG,
          isDefault: existingDefault.length === 0,
          isActive: true,
        })
        .onConflictDoNothing();
    });
  } finally {
    await close();
  }
}

if (isMainModule(import.meta.url)) {
  seedDatabase()
    .then(() => {
      console.log(
        `Database seed completed (${STOCK_DUEL_MAPS.length} Duel maps, primary server, and na-east-1 fixture server ensured).`,
      );
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error("Failed to seed database:", err);
      process.exit(1);
    });
}
