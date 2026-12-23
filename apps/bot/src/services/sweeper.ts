import type { Client, TextBasedChannel } from "discord.js";
import type { Database, PickupOriginChannel } from "@warfork-ranked/db";
import { defaultLogger, serializeError, type Logger } from "../logger.js";
import { buildMatchEndedEdit, formatQueueLabel } from "./embeds.js";
import { sweepExpiredPickups } from "./pickupEngine.js";
import type { StickyPanelManager } from "./stickyPanel.js";

function isSendableTextChannel(
  channel: unknown,
): channel is TextBasedChannel & {
  send: (options: unknown) => Promise<unknown>;
  messages: {
    fetch: (id: string) => Promise<{
      edit: (options: unknown) => Promise<unknown>;
    }>;
  };
} {
  if (!channel || typeof channel !== "object") {
    return false;
  }
  const c = channel as Record<string, unknown>;
  return (
    typeof c.send === "function" &&
    typeof c.messages === "object" &&
    c.messages !== null
  );
}

export async function updateOriginMessages(
  client: Client,
  originChannels: readonly PickupOriginChannel[],
  editPayload: ReturnType<typeof buildMatchEndedEdit>,
  noticeContent?: string,
  mentionUserIds: readonly string[] = [],
): Promise<void> {
  for (const origin of originChannels) {
    try {
      const channel = await client.channels
        .fetch(origin.channelId)
        .catch(() => null);
      if (!isSendableTextChannel(channel)) {
        continue;
      }
      if (origin.messageId) {
        try {
          const msg = await channel.messages.fetch(origin.messageId);
          await msg.edit(editPayload);
        } catch {
          // Message may have been deleted
        }
      }
      if (noticeContent) {
        await channel.send({
          content: noticeContent,
          allowedMentions: {
            parse: [],
            users: [...mentionUserIds],
          },
        });
      }
    } catch {
      // Best-effort per channel
    }
  }
}

export class PickupSweeper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;

  constructor(
    private readonly db: Database,
    private readonly client: Client,
    private readonly stickyPanels: StickyPanelManager,
    private readonly intervalMs: number = 15_000,
    private readonly logger: Logger = defaultLogger,
  ) {}

  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.inFlight) {
      return;
    }
    this.inFlight = true;
    try {
      const result = await sweepExpiredPickups(this.db);

      for (const item of result.timedOutCheckIns) {
        const label = formatQueueLabel(
          item.pickup.region,
          item.pickup.mappoolSlug,
        );
        const droppedMentions = item.droppedPlayers
          .map((p) => `<@${p.discordUserId}>`)
          .join(", ");
        const restoredMentions = item.restoredPlayers
          .map((p) => `<@${p.discordUserId}>`)
          .join(", ");

        const detail = [
          droppedMentions
            ? `${droppedMentions} did not ready up in time and was removed from queue (no cooldown).`
            : "Check-in timed out.",
          restoredMentions
            ? `${restoredMentions} was returned to the **${label}** queue.`
            : "",
        ]
          .filter(Boolean)
          .join(" ");

        await updateOriginMessages(
          this.client,
          item.pickup.originChannelsJson,
          buildMatchEndedEdit({
            pickup: item.pickup,
            headline: "Check-In Timed Out",
            detail,
          }),
          `⏱️ **Pickup #${item.pickup.id}** check-in timed out. ${detail}`,
          [
            ...item.droppedPlayers.map((p) => p.discordUserId),
            ...item.restoredPlayers.map((p) => p.discordUserId),
          ],
        );
      }

      for (const item of result.expiredActivePickups) {
        await updateOriginMessages(
          this.client,
          item.pickup.originChannelsJson,
          buildMatchEndedEdit({
            pickup: item.pickup,
            headline: "Expired",
            detail:
              "This pickup was not completed within 45 minutes and has expired. Any server reservation has been released.",
          }),
          `⏱️ **Pickup #${item.pickup.id}** expired after 45 minutes without a completed match.`,
        );
      }

      if (result.affectedScopes.length > 0) {
        await this.stickyPanels.scheduleRefreshForScopes(result.affectedScopes);
      }

      if (
        result.expiredQueueCount > 0 ||
        result.timedOutCheckIns.length > 0 ||
        result.expiredActivePickups.length > 0
      ) {
        this.logger.info("pickup_sweeper_tick", {
          expiredQueueCount: result.expiredQueueCount,
          timedOutCheckIns: result.timedOutCheckIns.length,
          expiredActivePickups: result.expiredActivePickups.length,
        });
      }
    } catch (err: unknown) {
      this.logger.error("pickup_sweeper_error", {
        error: serializeError(err),
      });
    } finally {
      this.inFlight = false;
    }
  }
}
