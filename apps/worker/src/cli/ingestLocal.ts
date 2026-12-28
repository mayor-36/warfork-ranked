import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  matchLogSchema,
  type MatchLog,
} from "@warfork-ranked/shared";
import { createDb, type Database } from "@warfork-ranked/db";
import { isMainModule, loadWorkspaceEnv } from "../env.js";
import {
  ingestMatch,
  DEFAULT_SEASON_ID,
  type IngestMatchResult,
} from "../ingest/processor.js";
import {
  matchDemoFile,
  type DemoFileCandidate,
} from "../sftp/demoMatcher.js";

export interface IngestLocalOptions {
  matchlogsDir?: string;
  demosDir?: string;
  seasonId?: string;
}

export interface IngestLocalSummary {
  totalFiles: number;
  ingested: number;
  skippedDuplicates: number;
  skippedBots: number;
  ranked: number;
  unranked: number;
  demosMatched: number;
  results: Array<{
    filename: string;
    result: IngestMatchResult;
    matchedDemoFilename: string | null;
  }>;
}

const DEFAULT_MATCHLOGS_DIR = fileURLToPath(
  new URL("../../fixtures/matchlogs", import.meta.url),
);
const DEFAULT_DEMOS_DIR = fileURLToPath(
  new URL("../../fixtures/demos", import.meta.url),
);

async function loadDemoCandidates(
  demosDir: string,
): Promise<DemoFileCandidate[]> {
  const entries = await readdir(demosDir, { withFileTypes: true });
  const candidates: DemoFileCandidate[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".wfdz22")) {
      continue;
    }
    const fileStats = await stat(join(demosDir, entry.name));
    candidates.push({
      filename: entry.name,
      sizeBytes: fileStats.size,
      mtimeMs: fileStats.mtimeMs,
    });
  }

  candidates.sort((a, b) => a.filename.localeCompare(b.filename));
  return candidates;
}

interface ParsedFixture {
  filename: string;
  endedAtMs: number;
  match: MatchLog;
}

async function loadMatchFixtures(
  matchlogsDir: string,
): Promise<ParsedFixture[]> {
  const entries = await readdir(matchlogsDir, { withFileTypes: true });
  const jsonFiles = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".json"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const parsed: ParsedFixture[] = [];

  for (const filename of jsonFiles) {
    const rawText = await readFile(join(matchlogsDir, filename), "utf8");
    const rawJson: unknown = JSON.parse(rawText);
    const match = matchLogSchema.parse(rawJson);
    const endedAtMs = Date.parse(match.endedAt);

    parsed.push({
      filename,
      endedAtMs,
      match,
    });
  }

  // Sort chronologically by endedAt ASC so incremental ingestion matches deterministic replay order
  parsed.sort((a, b) => {
    if (a.endedAtMs !== b.endedAtMs) {
      return a.endedAtMs - b.endedAtMs;
    }
    return a.filename.localeCompare(b.filename);
  });

  return parsed;
}

/**
 * Reads local fixture match logs and `.wfdz22` demo files, pairs them via
 * `matchDemoFile()`, and ingests each match chronologically via `ingestMatch()`.
 */
export async function ingestLocalFixtures(
  db: Database,
  options: IngestLocalOptions = {},
): Promise<IngestLocalSummary> {
  const matchlogsDir = options.matchlogsDir ?? DEFAULT_MATCHLOGS_DIR;
  const demosDir = options.demosDir ?? DEFAULT_DEMOS_DIR;
  const seasonId = options.seasonId ?? DEFAULT_SEASON_ID;

  const [fixtures, demoCandidates] = await Promise.all([
    loadMatchFixtures(matchlogsDir),
    loadDemoCandidates(demosDir),
  ]);

  let ingested = 0;
  let skippedDuplicates = 0;
  let skippedBots = 0;
  let ranked = 0;
  let unranked = 0;
  let demosMatched = 0;

  const results: IngestLocalSummary["results"] = [];

  for (const fixture of fixtures) {
    const matchedDemo = matchDemoFile(fixture.match, demoCandidates);
    if (matchedDemo) {
      demosMatched += 1;
    }

    const result = await ingestMatch(db, fixture.match, {
      demoFilename: matchedDemo?.filename ?? null,
      demoSizeBytes: matchedDemo?.sizeBytes ?? null,
      demoR2Key: null,
      seasonId,
    });

    if (result.status === "skipped_duplicate") {
      skippedDuplicates += 1;
    } else if (
      result.status === "skipped_bot" ||
      result.status === "skipped_non_standard_timelimit"
    ) {
      skippedBots += 1;
    } else {
      ingested += 1;
      if (result.isRanked) {
        ranked += 1;
      } else {
        unranked += 1;
      }
    }

    results.push({
      filename: fixture.filename,
      result,
      matchedDemoFilename: matchedDemo?.filename ?? null,
    });
  }

  return {
    totalFiles: fixtures.length,
    ingested,
    skippedDuplicates,
    skippedBots,
    ranked,
    unranked,
    demosMatched,
    results,
  };
}

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const { db, close } = createDb();

  try {
    const summary = await ingestLocalFixtures(db);

    for (const item of summary.results) {
      const demoLabel = item.matchedDemoFilename ?? "none";
      if (item.result.status === "skipped_duplicate") {
        console.log(
          `[skip] ${item.filename} (uuid=${item.result.matchUuid}, duplicate, demo=${demoLabel})`,
        );
      } else if (
        item.result.status === "skipped_bot" ||
        item.result.status === "skipped_non_standard_timelimit"
      ) {
        console.log(
          `[skip] ${item.filename} (uuid=${item.result.matchUuid}, ${item.result.unrankedReason})`,
        );
      } else {
        const rankLabel = item.result.isRanked
          ? "ranked"
          : `unranked:${item.result.unrankedReason ?? "unknown"}`;
        const regionLabel = item.result.region ?? "unknown";
        console.log(
          `[ok]   ${item.filename} (id=${item.result.matchId}, region=${regionLabel}, ${rankLabel}, winner=${item.result.winnerTeam ?? "draw"}, demo=${demoLabel})`,
        );
      }
    }

    console.log(
      `\nSummary: totalFiles=${summary.totalFiles}, ingested=${summary.ingested}, skippedDuplicates=${summary.skippedDuplicates}, skippedBots=${summary.skippedBots}, ranked=${summary.ranked}, unranked=${summary.unranked}, demosMatched=${summary.demosMatched}`,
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
      console.error("Failed to ingest local fixtures:", err);
      process.exit(1);
    });
}
