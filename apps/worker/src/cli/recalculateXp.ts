import { createDb } from "@warfork-ranked/db";
import { isMainModule, loadWorkspaceEnv } from "../env.js";
import { recalculateXp } from "../ingest/xp.js";
import { parseRecalculateArgs } from "./recalculate.js";

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const { gametype, seasonId } = parseRecalculateArgs(process.argv.slice(2));
  const { db, close } = createDb(undefined, { statement_timeout: 120_000 });

  try {
    const result = await recalculateXp(db, { gametype, seasonId });
    console.log(
      `Recalculated XP for gametype="${gametype}", season="${seasonId}"`,
    );
    console.log(
      `Matches replayed: ${result.matchesReplayed} | Cups replayed: ${result.cupsReplayed} | XP events created: ${result.xpEventsCreated} | Players with XP: ${result.playersWithXp}`,
    );

    if (result.topPlayers.length > 0) {
      console.log("\nTop XP Leaders:");
      result.topPlayers.forEach((player, index) => {
        console.log(
          `  ${index + 1}. ${player.latestName} (${player.steamId}) — Lv. ${player.level} (${player.totalXp.toLocaleString("en-US")} XP, ${player.matchesXpCount} duels)`,
        );
      });
    }
  } finally {
    await close();
  }
}

if (isMainModule(import.meta.url)) {
  main()
    .then(() => {
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error("Failed to recalculate XP:", err);
      process.exit(1);
    });
}
