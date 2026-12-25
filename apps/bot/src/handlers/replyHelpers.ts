import {
  MessageFlags,
  type ChatInputCommandInteraction,
  type EmbedBuilder,
  type MessageCreateOptions,
} from "discord.js";
import { NO_MENTIONS } from "../services/embeds.js";

export interface CommandReplyPayload {
  content?: string;
  embeds?: EmbedBuilder[];
  ephemeral?: boolean;
  allowedMentions?: MessageCreateOptions["allowedMentions"];
}

/**
 * Delivers a reply to an already-deferred public slash command interaction.
 * When `payload.ephemeral` is true, deletes the public "thinking..." placeholder
 * and sends an ephemeral follow-up so errors, ban notices, and no-ops stay private.
 */
export async function sendDeferredInteractionReply(
  interaction: ChatInputCommandInteraction,
  payload: CommandReplyPayload,
): Promise<void> {
  if (payload.ephemeral) {
    await interaction.deleteReply().catch(() => {});
    await interaction.followUp({
      content: payload.content,
      embeds: payload.embeds,
      flags: MessageFlags.Ephemeral,
      allowedMentions: payload.allowedMentions ?? NO_MENTIONS,
    });
    return;
  }

  await interaction.editReply({
    content: payload.content,
    embeds: payload.embeds,
    allowedMentions: payload.allowedMentions ?? NO_MENTIONS,
  });
}
