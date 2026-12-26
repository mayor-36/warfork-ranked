import {
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from "discord.js";

export function buildSlashCommandDefinitions(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  const linkCmd = new SlashCommandBuilder()
    .setName("link")
    .setDescription("Link your Warfork Ranked Steam account using a verification code")
    .addStringOption((opt) =>
      opt
        .setName("code")
        .setDescription("Verification code from your Warfork Ranked profile (WFR-XXXX-XXXX)")
        .setRequired(true)
        .setMinLength(8)
        .setMaxLength(24),
    );

  const unlinkCmd = new SlashCommandBuilder()
    .setName("unlink")
    .setDescription("Unlink your Warfork Ranked Steam account from Discord");

  const whoamiCmd = new SlashCommandBuilder()
    .setName("whoami")
    .setDescription("Show your linked Warfork Ranked account, Duel ratings, and pickup settings");

  const addCmd = new SlashCommandBuilder()
    .setName("add")
    .setDescription("Join a Warfork Ranked 1v1 Duel pickup queue")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((opt) =>
      opt
        .setName("region")
        .setDescription("Queue region (e.g. eu, na)")
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addStringOption((opt) =>
      opt
        .setName("pool")
        .setDescription("Mappool (defaults to Warfork Ranked Duel pool; or pick a custom cup pool)")
        .setRequired(false)
        .setAutocomplete(true),
    );

  const removeCmd = new SlashCommandBuilder()
    .setName("remove")
    .setDescription("Leave one or all Warfork Ranked pickup queues")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((opt) =>
      opt
        .setName("region")
        .setDescription("Region to leave (omit to leave all queues)")
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addStringOption((opt) =>
      opt
        .setName("pool")
        .setDescription("Mappool to leave (e.g. default or a custom cup pool)")
        .setRequired(false)
        .setAutocomplete(true),
    );

  const whoCmd = new SlashCommandBuilder()
    .setName("who")
    .setDescription("Show players currently queued and ongoing pickup matches")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((opt) =>
      opt
        .setName("region")
        .setDescription("Filter by region")
        .setRequired(false)
        .setAutocomplete(true),
    );

  const expireCmd = new SlashCommandBuilder()
    .setName("expire")
    .setDescription("Set your automatic queue expiration time (10-240 minutes)")
    .addIntegerOption((opt) =>
      opt
        .setName("minutes")
        .setDescription("Minutes before you automatically leave queues (10-240)")
        .setRequired(true)
        .setMinValue(10)
        .setMaxValue(240),
    );

  const autoReadyCmd = new SlashCommandBuilder()
    .setName("auto_ready")
    .setDescription("Toggle automatic ready check-in when a pickup pops")
    .addBooleanOption((opt) =>
      opt
        .setName("enabled")
        .setDescription("Enable or disable auto-ready")
        .setRequired(true),
    );

  const cancelCmd = new SlashCommandBuilder()
    .setName("cancel")
    .setDescription("Vote to mutually cancel your active pickup match")
    .setContexts(InteractionContextType.Guild);

  const promoteCmd = new SlashCommandBuilder()
    .setName("promote")
    .setDescription("Ping the server's pickup role to fill a Duel queue (cooldown enforced)")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((opt) =>
      opt
        .setName("region")
        .setDescription("Queue region (e.g. eu, na)")
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addStringOption((opt) =>
      opt
        .setName("pool")
        .setDescription("Mappool (defaults to Warfork Ranked Duel pool; or pick a custom cup pool)")
        .setRequired(false)
        .setAutocomplete(true),
    );

  const topCmd = new SlashCommandBuilder()
    .setName("top")
    .setDescription("Show the Warfork Ranked Duel leaderboard")
    .addStringOption((opt) =>
      opt
        .setName("region")
        .setDescription("Region (e.g. eu, na)")
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addStringOption((opt) =>
      opt
        .setName("map")
        .setDescription("Optional Duel map slug (or 'all')")
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addIntegerOption((opt) =>
      opt
        .setName("page")
        .setDescription("Leaderboard page number (1-20)")
        .setRequired(false)
        .setMinValue(1)
        .setMaxValue(20),
    );

  const statsCmd = new SlashCommandBuilder()
    .setName("stats")
    .setDescription("Show a player's Warfork Ranked Duel ratings and stats")
    .addStringOption((opt) =>
      opt
        .setName("player")
        .setDescription("Player name, @mention, or SteamID64 (defaults to yourself)")
        .setRequired(false)
        .setMaxLength(64),
    )
    .addStringOption((opt) =>
      opt
        .setName("region")
        .setDescription("Region (e.g. eu, na)")
        .setRequired(false)
        .setAutocomplete(true),
    );

  const lastgamesCmd = new SlashCommandBuilder()
    .setName("lastgames")
    .setDescription("Show recent Warfork Ranked Duel matches")
    .addStringOption((opt) =>
      opt
        .setName("player")
        .setDescription("Optional player name, @mention, or SteamID64")
        .setRequired(false)
        .setMaxLength(64),
    )
    .addStringOption((opt) =>
      opt
        .setName("region")
        .setDescription("Filter by region")
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addIntegerOption((opt) =>
      opt
        .setName("count")
        .setDescription("Number of matches to show (1-10, default 5)")
        .setRequired(false)
        .setMinValue(1)
        .setMaxValue(10),
    );

  const h2hCmd = new SlashCommandBuilder()
    .setName("h2h")
    .setDescription("Show head-to-head Duel history between two players")
    .addStringOption((opt) =>
      opt
        .setName("player1")
        .setDescription("First player name, @mention, or SteamID64")
        .setRequired(true)
        .setMaxLength(64),
    )
    .addStringOption((opt) =>
      opt
        .setName("player2")
        .setDescription("Second player (defaults to yourself if linked)")
        .setRequired(false)
        .setMaxLength(64),
    )
    .addStringOption((opt) =>
      opt
        .setName("region")
        .setDescription("Optional region filter")
        .setRequired(false)
        .setAutocomplete(true),
    );

  const serversCmd = new SlashCommandBuilder()
    .setName("servers")
    .setDescription("Show live Warfork Ranked game servers and connect addresses")
    .addStringOption((opt) =>
      opt
        .setName("region")
        .setDescription("Optional region filter")
        .setRequired(false)
        .setAutocomplete(true),
    );

  const mapsCmd = new SlashCommandBuilder()
    .setName("maps")
    .setDescription("List active Duel maps and global cup mappools")
    .addStringOption((opt) =>
      opt
        .setName("pool")
        .setDescription("Mappool to inspect (defaults to Warfork Ranked Duel pool)")
        .setRequired(false)
        .setAutocomplete(true),
    );

  const setupCmd = new SlashCommandBuilder()
    .setName("setup")
    .setDescription("Configure Warfork Ranked pickup channels, feeds, and sticky panels")
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .addSubcommand((sub) =>
      sub
        .setName("channel")
        .setDescription("Configure this channel for Warfork Ranked pickups and/or match feeds")
        .addStringOption((opt) =>
          opt
            .setName("mode")
            .setDescription("Channel mode")
            .setRequired(true)
            .addChoices(
              { name: "Pickup Queue", value: "pickup" },
              { name: "Ranked Match Feed", value: "feed" },
              { name: "Both (Pickup + Feed)", value: "both" },
            ),
        )
        .addStringOption((opt) =>
          opt
            .setName("scope")
            .setDescription("Queue pool scope")
            .setRequired(false)
            .addChoices(
              { name: "Shared Global Pool (default)", value: "global" },
              { name: "Private Server-Only Pool", value: "private" },
            ),
        )
        .addStringOption((opt) =>
          opt
            .setName("regions")
            .setDescription('Allowed regions (e.g. "all", "eu", "na", or "eu, na")')
            .setRequired(false),
        )
        .addStringOption((opt) =>
          opt
            .setName("mappool")
            .setDescription(
              'Lock channel to one mappool ("any" to unlock, "default", or a cup/custom pool slug)',
            )
            .setRequired(false)
            .setAutocomplete(true),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("text_commands")
            .setDescription("Enable classic text commands (!add, ++, --) in this channel")
            .setRequired(false),
        )
        .addStringOption((opt) =>
          opt
            .setName("prefix")
            .setDescription("Text command prefix when text_commands is enabled (default: !)")
            .setRequired(false)
            .setMinLength(1)
            .setMaxLength(8),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("shorthand")
            .setDescription("Enable ++ / -- / +eu shorthand when text_commands is enabled")
            .setRequired(false),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("sticky_panel")
            .setDescription("Maintain a Live Sticky Queue Panel in this channel")
            .setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("promote-role")
        .setDescription("Configure the Discord role pinged by /promote and its cooldown")
        .addRoleOption((opt) =>
          opt
            .setName("role")
            .setDescription("Role to mention when promoting a pickup")
            .setRequired(true),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("cooldown_minutes")
            .setDescription("Cooldown between /promote pings (5-60 minutes, default 15)")
            .setRequired(false)
            .setMinValue(5)
            .setMaxValue(60),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("feed")
        .setDescription("Configure Ranked Match Feed regional subscriptions for this channel")
        .addStringOption((opt) =>
          opt
            .setName("regions")
            .setDescription('Regions to subscribe to (e.g. "eu, na", "all", or "off")')
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("panel-refresh")
        .setDescription("Repost the Live Sticky Queue Panel at the bottom of this channel"),
    );

  const mappoolCmd = new SlashCommandBuilder()
    .setName("mappool")
    .setDescription("Warfork Ranked staff: manage global pickup cup mappools")
    .addSubcommand((sub) =>
      sub
        .setName("list")
        .setDescription(
          "List default, active live cup, and custom pickup mappools",
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("create")
        .setDescription("Create a new global pickup cup mappool")
        .addStringOption((opt) =>
          opt
            .setName("slug")
            .setDescription("Short lowercase slug (e.g. wintercup)")
            .setRequired(true)
            .setMinLength(2)
            .setMaxLength(32),
        )
        .addStringOption((opt) =>
          opt
            .setName("display_name")
            .setDescription("Human-readable mappool name")
            .setRequired(true)
            .setMinLength(1)
            .setMaxLength(64),
        )
        .addStringOption((opt) =>
          opt
            .setName("maps")
            .setDescription("Comma or space-separated active Duel map slugs")
            .setRequired(true),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("active")
            .setDescription("Whether this mappool is active (default: true)")
            .setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("edit")
        .setDescription("Edit an existing global pickup cup mappool")
        .addStringOption((opt) =>
          opt
            .setName("slug")
            .setDescription("Existing mappool slug")
            .setRequired(true)
            .setAutocomplete(true),
        )
        .addStringOption((opt) =>
          opt
            .setName("display_name")
            .setDescription("Updated display name")
            .setRequired(false)
            .setMinLength(1)
            .setMaxLength(64),
        )
        .addStringOption((opt) =>
          opt
            .setName("maps")
            .setDescription("Updated comma or space-separated active Duel map slugs")
            .setRequired(false),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("active")
            .setDescription("Set active/inactive")
            .setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("delete")
        .setDescription("Delete a global pickup cup mappool")
        .addStringOption((opt) =>
          opt
            .setName("slug")
            .setDescription("Mappool slug to delete")
            .setRequired(true)
            .setAutocomplete(true),
        ),
    );

  const pickupCmd = new SlashCommandBuilder()
    .setName("pickup")
    .setDescription("Warfork Ranked staff: pickup moderation commands")
    .addSubcommand((sub) =>
      sub
        .setName("force-cancel")
        .setDescription("Force-cancel an active or check-in pickup match")
        .addIntegerOption((opt) =>
          opt
            .setName("pickup_id")
            .setDescription("Pickup match ID")
            .setRequired(true)
            .setMinValue(1)
            .setAutocomplete(true),
        )
        .addStringOption((opt) =>
          opt
            .setName("reason")
            .setDescription("Optional reason recorded in the audit log")
            .setRequired(false)
            .setMaxLength(200),
        ),
    );

  const cupCmd = new SlashCommandBuilder()
    .setName("cup")
    .setDescription("Browse, join, check in, and manage Warfork Ranked Duel Cups")
    .addSubcommand((sub) =>
      sub
        .setName("list")
        .setDescription("List upcoming, open, and live Warfork Ranked Duel Cups"),
    )
    .addSubcommand((sub) =>
      sub
        .setName("info")
        .setDescription("Show cup details with Register, Withdraw, and Check In buttons")
        .addStringOption((opt) =>
          opt
            .setName("cup")
            .setDescription("Cup slug")
            .setRequired(true)
            .setAutocomplete(true)
            .setMinLength(3)
            .setMaxLength(48),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("join")
        .setDescription("Register for a Warfork Ranked Duel Cup (or join the waitlist)")
        .addStringOption((opt) =>
          opt
            .setName("cup")
            .setDescription("Cup slug")
            .setRequired(true)
            .setAutocomplete(true)
            .setMinLength(3)
            .setMaxLength(48),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("leave")
        .setDescription("Withdraw your registration from a Warfork Ranked Duel Cup")
        .addStringOption((opt) =>
          opt
            .setName("cup")
            .setDescription("Cup slug")
            .setRequired(true)
            .setAutocomplete(true)
            .setMinLength(3)
            .setMaxLength(48),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("checkin")
        .setDescription("Check in for a Warfork Ranked Duel Cup during the check-in window")
        .addStringOption((opt) =>
          opt
            .setName("cup")
            .setDescription("Cup slug")
            .setRequired(true)
            .setAutocomplete(true)
            .setMinLength(3)
            .setMaxLength(48),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("bracket")
        .setDescription("Show current matchups, live series scores, and the bracket link")
        .addStringOption((opt) =>
          opt
            .setName("cup")
            .setDescription("Cup slug")
            .setRequired(true)
            .setAutocomplete(true)
            .setMinLength(3)
            .setMaxLength(48),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("bind")
        .setDescription("Bind this channel to receive announcements for a cup")
        .addStringOption((opt) =>
          opt
            .setName("cup")
            .setDescription("Cup slug")
            .setRequired(true)
            .setAutocomplete(true)
            .setMinLength(3)
            .setMaxLength(48),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("unbind")
        .setDescription("Unbind this channel from a cup's announcements")
        .addStringOption((opt) =>
          opt
            .setName("cup")
            .setDescription("Cup slug")
            .setRequired(true)
            .setAutocomplete(true)
            .setMinLength(3)
            .setMaxLength(48),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("provision")
        .setDescription("Manually assign or retry an RCON game server for a cup match")
        .addStringOption((opt) =>
          opt
            .setName("cup")
            .setDescription("Cup slug")
            .setRequired(true)
            .setAutocomplete(true)
            .setMinLength(3)
            .setMaxLength(48),
        )
        .addStringOption((opt) =>
          opt
            .setName("match_key")
            .setDescription("Bracket match key (e.g. W1-1, L2-1, GF-1)")
            .setRequired(true)
            .setAutocomplete(true)
            .setMinLength(2)
            .setMaxLength(16),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("veto-reset")
        .setDescription("Reset a stuck or incomplete map veto for a cup match back to pending")
        .addStringOption((opt) =>
          opt
            .setName("cup")
            .setDescription("Cup slug")
            .setRequired(true)
            .setAutocomplete(true)
            .setMinLength(3)
            .setMaxLength(48),
        )
        .addStringOption((opt) =>
          opt
            .setName("match_key")
            .setDescription("Bracket match key (e.g. W1-1, L2-1, GF-1)")
            .setRequired(true)
            .setAutocomplete(true)
            .setMinLength(2)
            .setMaxLength(16),
        ),
    );

  return [
    linkCmd.toJSON(),
    unlinkCmd.toJSON(),
    whoamiCmd.toJSON(),
    addCmd.toJSON(),
    removeCmd.toJSON(),
    whoCmd.toJSON(),
    expireCmd.toJSON(),
    autoReadyCmd.toJSON(),
    cancelCmd.toJSON(),
    promoteCmd.toJSON(),
    topCmd.toJSON(),
    statsCmd.toJSON(),
    lastgamesCmd.toJSON(),
    h2hCmd.toJSON(),
    serversCmd.toJSON(),
    mapsCmd.toJSON(),
    setupCmd.toJSON(),
    mappoolCmd.toJSON(),
    pickupCmd.toJSON(),
    cupCmd.toJSON(),
  ];
}
