import { createDb } from "@warfork-ranked/db";
import { isMainModule, loadWorkspaceEnv } from "../env.js";
import { recalculateAchievements } from "../ingest/achievements.js";
import { parseRecalculateArgs } from "./recalculate.js";

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const { gametype, seasonId } = parseRecalculateArgs(process.argv.slice(2));
  const { db, close } = createDb(undefined, { statement_timeout: 120_000 });

  try {
    const result = await recalculateAchievements(db, { gametype, seasonId });
    console.log(
      `Recalculated achievements for gametype="${result.gametype}", season="${result.seasonId}"`,
    );
    console.log(
      `Matches replayed: ${result.matchesReplayed} | Achievements unlocked: ${result.achievementsUnlocked} | Players with achievements: ${result.playersWithAchievements}`,
    );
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
      console.error("Failed to recalculate achievements:", err);
      process.exit(1);
    });
}
