import { REST, Routes } from "discord.js";
import { buildSlashCommandDefinitions } from "./commands/definitions.js";
import { isMainModule, loadWorkspaceEnv, parseBotEnv } from "./env.js";
import { defaultLogger, serializeError } from "./logger.js";

export async function registerSlashCommands(): Promise<void> {
  loadWorkspaceEnv();
  const env = parseBotEnv();

  if (!env.discordBotToken) {
    throw new Error("DISCORD_BOT_TOKEN is required to register slash commands.");
  }
  if (!env.discordClientId) {
    throw new Error("DISCORD_CLIENT_ID is required to register slash commands.");
  }

  const commands = buildSlashCommandDefinitions();
  const rest = new REST({ version: "10" }).setToken(env.discordBotToken);

  if (env.discordGuildId) {
    defaultLogger.info("registering_guild_slash_commands", {
      guildId: env.discordGuildId,
      count: commands.length,
    });
    await rest.put(
      Routes.applicationGuildCommands(env.discordClientId, env.discordGuildId),
      { body: commands },
    );
    defaultLogger.info("guild_slash_commands_registered", {
      guildId: env.discordGuildId,
      count: commands.length,
    });
    return;
  }

  defaultLogger.info("registering_global_slash_commands", {
    count: commands.length,
  });
  await rest.put(Routes.applicationCommands(env.discordClientId), {
    body: commands,
  });
  defaultLogger.info("global_slash_commands_registered", {
    count: commands.length,
  });
}

if (isMainModule(import.meta.url)) {
  registerSlashCommands()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      defaultLogger.error("slash_command_registration_failed", {
        error: serializeError(err),
      });
      process.exit(1);
    });
}
