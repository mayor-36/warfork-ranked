/*
Warfork Ranked — Free-For-All Deathmatch (`dm_ranked`) Gametype (AngelScript)
Based on Warsow/Warfork stock FFA DM with Warfork Ranked ceremonial DM logging
and automatic return to `duel_ranked`.
*/

void DM_playerKilled( Entity @target, Entity @attacker, Entity @inflictor )
{
    if ( match.getState() != MATCH_STATE_PLAYTIME )
        return;

    if ( @target.client == null )
        return;

    target.client.stats.setScore( target.client.stats.frags - target.client.stats.suicides );
    if ( @attacker != null && @attacker.client != null )
        attacker.client.stats.setScore( attacker.client.stats.frags - attacker.client.stats.suicides );

    if ( ( G_PointContents( target.origin ) & CONTENTS_NODROP ) == 0 )
    {
        if ( target.client.weapon > WEAP_GUNBLADE )
            GENERIC_DropCurrentWeapon( target.client, true );
    }

    award_playerKilled( @target, @attacker, @inflictor );
}

void DM_SetUpMatch()
{
    int i, j;
    Entity @ent;
    Team @team;

    G_RemoveAllProjectiles();
    gametype.shootingDisabled = false;
    gametype.readyAnnouncementEnabled = false;
    gametype.scoreAnnouncementEnabled = true;
    gametype.countdownEnabled = true;

    for ( i = TEAM_PLAYERS; i < GS_MAX_TEAMS; i++ )
    {
        @team = @G_GetTeam( i );
        team.stats.clear();

        for ( j = 0; @team.ent( j ) != null; j++ )
        {
            @ent = @team.ent( j );
            ent.client.stats.clear();
            ent.client.respawn( false );
        }
    }

    G_Items_RespawnByType( IT_ARMOR, 0, 15 );
    G_Items_RespawnByType( IT_HEALTH, HEALTH_MEGA, 15 );
    G_Items_RespawnByType( IT_HEALTH, HEALTH_ULTRA, 15 );
    G_Items_RespawnByType( IT_POWERUP, 0, brandom( 20, 40 ) );
    G_RemoveDeadBodies();

    int soundindex = G_SoundIndex( "sounds/announcer/countdown/fight0" + ( 1 + ( rand() & 1 ) ) );
    G_AnnouncerSound( null, soundindex, GS_MAX_TEAMS, false, null );
    G_CenterPrintMsg( null, "FIGHT!" );
}

bool GT_Command( Client @client, const String &cmdString, const String &argsString, int argc )
{
    if ( cmdString == "say" || cmdString == "say_team" )
        return WF_Ranked_Moderation_OnChatCommand( @client, cmdString, argsString );

    if ( cmdString == "drop" )
    {
        String token;
        for ( int i = 0; i < argc; i++ )
        {
            token = argsString.getToken( i );
            if ( token.len() == 0 )
                break;

            if ( token == "weapon" || token == "fullweapon" )
                GENERIC_DropCurrentWeapon( client, true );
            else if ( token == "strong" )
                GENERIC_DropCurrentAmmoStrong( client );
            else
                GENERIC_CommandDropItem( client, token );
        }
        return true;
    }
    else if ( cmdString == "cvarinfo" )
    {
        GENERIC_CheatVarResponse( client, cmdString, argsString, argc );
        return true;
    }
    else if ( cmdString == "gametype" )
    {
        String response = "";
        Cvar fs_game( "fs_game", "", 0 );
        String manifest = gametype.manifest;

        response += "\n";
        response += "Gametype " + gametype.name + " : " + gametype.title + "\n";
        response += "----------------\n";
        response += "Version: " + gametype.version + "\n";
        response += "Author: " + gametype.author + "\n";
        response += "Mod: " + fs_game.string + ( !manifest.empty() ? " (manifest: " + manifest + ")" : "" ) + "\n";
        response += "----------------\n";

        G_PrintMsg( client.getEnt(), response );
        return true;
    }

    return false;
}

bool GT_UpdateBotStatus( Entity @ent )
{
    return GENERIC_UpdateBotStatus( ent );
}

Entity @GT_SelectSpawnPoint( Entity @self )
{
    return GENERIC_SelectBestRandomSpawnPoint( self, "info_player_deathmatch" );
}

String @GT_ScoreboardMessage( uint maxlen )
{
    String scoreboardMessage = "";
    String entry;
    Team @team;
    Entity @ent;
    int i;

    @team = @G_GetTeam( TEAM_PLAYERS );

    for ( i = 0; @team.ent( i ) != null; i++ )
    {
        @ent = @team.ent( i );

        int playerID = ( ent.isGhosting() && ( match.getState() == MATCH_STATE_PLAYTIME ) ) ? -( ent.playerNum + 1 ) : ent.playerNum;

        entry = "&p " + playerID + " " + playerID + " "
                + ent.client.stats.score + " "
                + ent.client.stats.frags + " "
                + ent.client.stats.deaths + " "
                + ent.client.stats.suicides + " "
                + ent.client.ping + " "
                + ( ent.client.isReady() ? "1" : "0" ) + " ";

        if ( scoreboardMessage.len() + entry.len() < maxlen )
            scoreboardMessage += entry;
    }

    return scoreboardMessage;
}

void GT_ScoreEvent( Client @client, const String &score_event, const String &args )
{
    if ( score_event == "kill" )
    {
        Entity @attacker = null;
        if ( @client != null )
            @attacker = @client.getEnt();

        int arg1 = args.getToken( 0 ).toInt();
        int arg2 = args.getToken( 1 ).toInt();

        DM_playerKilled( G_GetEntity( arg1 ), attacker, G_GetEntity( arg2 ) );
    }

    // --- WARFORK RANKED HOOK START ---
    WF_DM_OnScoreEvent( @client, score_event, args );
    // --- WARFORK RANKED HOOK END ---
}

void GT_PlayerRespawn( Entity @ent, int old_team, int new_team )
{
    if ( ent.isGhosting() )
        return;

    if ( gametype.isInstagib )
    {
        ent.client.inventoryGiveItem( WEAP_INSTAGUN );
        ent.client.inventorySetCount( AMMO_INSTAS, 1 );
        ent.client.inventorySetCount( AMMO_WEAK_INSTAS, 1 );
    }
    else
    {
        Item @item;
        Item @ammoItem;

        ent.client.inventorySetCount( WEAP_GUNBLADE, 1 );
        ent.client.inventorySetCount( AMMO_GUNBLADE, 1 );

        if ( match.getState() <= MATCH_STATE_WARMUP )
        {
            for ( int i = WEAP_GUNBLADE + 1; i < WEAP_TOTAL; i++ )
            {
                if ( i == WEAP_INSTAGUN )
                    continue;

                ent.client.inventoryGiveItem( i );

                @item = @G_GetItem( i );
                @ammoItem = @G_GetItem( item.ammoTag );
                if ( @ammoItem != null )
                    ent.client.inventorySetCount( ammoItem.tag, ammoItem.inventoryMax );

                @ammoItem = item.weakAmmoTag == AMMO_NONE ? null : @G_GetItem( item.weakAmmoTag );
                if ( @ammoItem != null )
                    ent.client.inventorySetCount( ammoItem.tag, ammoItem.inventoryMax );
            }

            ent.client.inventoryGiveItem( ARMOR_YA );
        }
    }

    if ( ent.client.canSelectWeapon( WEAP_ROCKETLAUNCHER ) )
        ent.client.selectWeapon( WEAP_ROCKETLAUNCHER );
    else
        ent.client.selectWeapon( -1 );

    ent.respawnEffect();
}

void GT_ThinkRules()
{
    if ( match.scoreLimitHit() || match.timeLimitHit() || match.suddenDeathFinished() )
    {
        if ( !match.checkExtendPlayTime() )
            match.launchState( match.getState() + 1 );
    }

    GENERIC_Think();

    // --- WARFORK RANKED HOOK START ---
    WF_DM_OnThink();
    WF_Ranked_Moderation_OnThink();
    WF_Ranked_ConsoleSay_OnThink();
    // --- WARFORK RANKED HOOK END ---

    if ( match.getState() >= MATCH_STATE_POSTMATCH )
        return;

    for ( int i = 0; i < maxClients; i++ )
    {
        Entity @ent = @G_GetClient( i ).getEnt();
        if ( ent.client.state() >= CS_SPAWNED && ent.team != TEAM_SPECTATOR )
        {
            if ( ent.health > ent.maxHealth )
            {
                ent.health -= ( frameTime * 0.001f );
                if ( ent.health < ent.maxHealth )
                    ent.health = ent.maxHealth;
            }
        }
    }
}

bool GT_MatchStateFinished( int incomingMatchState )
{
    if ( match.getState() <= MATCH_STATE_WARMUP && incomingMatchState > MATCH_STATE_WARMUP
            && incomingMatchState < MATCH_STATE_POSTMATCH )
        match.startAutorecord();

    if ( match.getState() == MATCH_STATE_POSTMATCH )
        match.stopAutorecord();

    return true;
}

void GT_MatchStateStarted()
{
    switch ( match.getState() )
    {
    case MATCH_STATE_WARMUP:
        gametype.pickableItemsMask = gametype.spawnableItemsMask;
        gametype.dropableItemsMask = gametype.spawnableItemsMask;
        GENERIC_SetUpWarmup();
        SpawnIndicators::Create( "info_player_deathmatch", TEAM_PLAYERS );
        // --- WARFORK RANKED HOOK START ---
        WF_DM_OnWarmup();
        // --- WARFORK RANKED HOOK END ---
        break;

    case MATCH_STATE_COUNTDOWN:
        gametype.pickableItemsMask = 0;
        gametype.dropableItemsMask = 0;
        GENERIC_SetUpCountdown();
        SpawnIndicators::Delete();
        break;

    case MATCH_STATE_PLAYTIME:
        gametype.pickableItemsMask = gametype.spawnableItemsMask;
        gametype.dropableItemsMask = gametype.spawnableItemsMask;
        DM_SetUpMatch();
        // --- WARFORK RANKED HOOK START ---
        WF_DM_OnMatchStart();
        // --- WARFORK RANKED HOOK END ---
        break;

    case MATCH_STATE_POSTMATCH:
        gametype.pickableItemsMask = 0;
        gametype.dropableItemsMask = 0;
        GENERIC_SetUpEndMatch();
        // --- WARFORK RANKED HOOK START ---
        WF_DM_OnMatchEnd();
        // --- WARFORK RANKED HOOK END ---
        break;

    default:
        break;
    }
}

void GT_Shutdown()
{
    // --- WARFORK RANKED HOOK START ---
    WF_DM_OnShutdown();
    // --- WARFORK RANKED HOOK END ---
}

void GT_SpawnGametype()
{
    // --- WARFORK RANKED HOOK START ---
    WF_DM_OnSpawnGametype();
    WF_Ranked_ConsoleSay_OnSpawnGametype();
    // --- WARFORK RANKED HOOK END ---
}

void GT_InitGametype()
{
    gametype.title = "Deathmatch (Ranked)";
    gametype.version = "1.00";
    gametype.author = "Warfork Ranked";

    if ( !G_FileExists( "configs/server/gametypes/" + gametype.name + ".cfg" ) )
    {
        String config = "// '" + gametype.title + "' gametype configuration file\n"
            + "set g_scorelimit \"0\"\n"
            + "set g_timelimit \"10\"\n"
            + "set g_warmup_timelimit \"3\"\n"
            + "set g_match_extendedtime \"0\"\n"
            + "set g_allow_falldamage \"1\"\n"
            + "set g_allow_selfdamage \"1\"\n"
            + "set g_allow_teamdamage \"0\"\n"
            + "set g_allow_stun \"1\"\n"
            + "set g_teams_maxplayers \"16\"\n"
            + "set g_teams_allow_uneven \"0\"\n"
            + "set g_countdown_time \"5\"\n"
            + "set g_maxtimeouts \"0\"\n"
            + "\necho \"" + gametype.name + ".cfg executed\"\n";

        G_WriteFile( "configs/server/gametypes/" + gametype.name + ".cfg", config );
        G_CmdExecute( "exec configs/server/gametypes/" + gametype.name + ".cfg silent\n" );
    }

    gametype.spawnableItemsMask = ( IT_WEAPON | IT_AMMO | IT_ARMOR | IT_HEALTH | IT_POWERUP );
    if ( gametype.isInstagib )
        gametype.spawnableItemsMask &= ~uint( G_INSTAGIB_NEGATE_ITEMMASK );

    gametype.respawnableItemsMask = gametype.spawnableItemsMask;
    gametype.dropableItemsMask = gametype.spawnableItemsMask;
    gametype.pickableItemsMask = ( gametype.spawnableItemsMask | gametype.dropableItemsMask );

    gametype.isTeamBased = false;
    gametype.isRace = false;
    gametype.hasChallengersQueue = false;
    gametype.maxPlayersPerTeam = 16;

    gametype.ammoRespawn = 20;
    gametype.armorRespawn = 25;
    gametype.weaponRespawn = 5;
    gametype.healthRespawn = 25;
    gametype.powerupRespawn = 90;
    gametype.megahealthRespawn = 20;
    gametype.ultrahealthRespawn = 40;

    gametype.readyAnnouncementEnabled = false;
    gametype.scoreAnnouncementEnabled = false;
    gametype.countdownEnabled = false;
    gametype.mathAbortDisabled = false;
    gametype.shootingDisabled = false;
    gametype.infiniteAmmo = false;
    gametype.canForceModels = true;
    gametype.canShowMinimap = false;
    gametype.teamOnlyMinimap = false;
    gametype.mmCompatible = false;
    gametype.spawnpointRadius = 64;

    if ( gametype.isInstagib )
        gametype.spawnpointRadius *= 2;

    for ( int team = TEAM_PLAYERS; team < GS_MAX_TEAMS; team++ )
        gametype.setTeamSpawnsystem( team, SPAWNSYSTEM_INSTANT, 0, 0, false );

    G_ConfigString( CS_SCB_PLAYERTAB_LAYOUT, "%a l1 %n 112 %i 48 %i 44 %i 44 %i 38 %l 38 %r l1" );
    G_ConfigString( CS_SCB_PLAYERTAB_TITLES, "AVATAR Name Score Frags Deaths Sui Ping R" );

    G_RegisterCommand( "drop" );
    G_RegisterCommand( "gametype" );

    G_Print( "Gametype '" + gametype.title + "' initialized\n" );

    // --- WARFORK RANKED HOOK START ---
    WF_DM_Init();
    WF_Ranked_Moderation_Init();
    WF_Ranked_ConsoleSay_Init();
    // --- WARFORK RANKED HOOK END ---
}
