import { createDb } from "@warfork-ranked/db";
import { syncMapsWithR2 } from "../admin/syncMapsR2.js";
import { isMainModule, loadWorkspaceEnv, parseWorkerEnv } from "../env.js";
import { createR2Uploader } from "../storage/r2.js";

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const env = parseWorkerEnv();
  const r2Uploader = createR2Uploader(env);
  const { db, close } = createDb(env.databaseUrl);

  try {
    const summary = await syncMapsWithR2(db, {
      r2Uploader,
      localThumbnailsDir: env.localMapThumbnailsDir,
    });
    console.log(JSON.stringify(summary, null, 2));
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
      console.error(
        "R2 maps sync failed:",
        err instanceof Error ? err.message : String(err),
      );
      process.exit(1);
    });
}
