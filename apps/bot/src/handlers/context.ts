import type { Client } from "discord.js";
import type { Database } from "@warfork-ranked/db";
import type { BotEnv } from "../env.js";
import type { Logger } from "../logger.js";
import type { CompetitionCoordinator } from "../services/competitionCoordinator.js";
import type { StickyPanelManager } from "../services/stickyPanel.js";
import type { WebApiClient } from "../services/webClient.js";
import type { WorkerBotClient } from "../services/workerClient.js";

export interface BotRuntimeContext {
  db: Database;
  client: Client;
  env: BotEnv;
  webClient: WebApiClient;
  workerClient: WorkerBotClient;
  stickyPanels: StickyPanelManager;
  competitionCoordinator?: Pick<
    CompetitionCoordinator,
    "handleEvent" | "sweepPendingEvents"
  > & {
    provisionMatchAndNotify?: (
      competitionId: number,
      cupMatchId: number,
      options?: { initialMapSlug?: string | null },
    ) => ReturnType<
      typeof import("../services/competitionCoordinator.js").provisionCupMatchAndNotify
    >;
    provisionCeremonialDmAndNotify?: (
      competitionId: number,
    ) => ReturnType<
      typeof import("../services/competitionCoordinator.js").provisionCeremonialDmAndNotify
    >;
  };
  logger: Logger;
}
