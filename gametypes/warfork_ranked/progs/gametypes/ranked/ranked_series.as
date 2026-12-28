/*
Warfork Ranked — Best-of-N Duel Series Callvote, Player Lock & Auto-Map Queue (AngelScript)
License: MIT

Registers:
  - `callvote series <bo1|bo3|bo5|bo7>`
  - console command `series` (prints current series state, running score & map queue)

Persists active series state across map changes in `ranked/series_state.dat`:
  SERIES <bestOf> <winsA> <winsB> <advantageA> <cupMatchId> <updatedUnix> <steamIdA> "<nameA>" <steamIdB> "<nameB>"
  MAPS <currentIdx> <map1> <map2> ...

While a series is active:
  - `gametype.hasChallengersQueue` is forced `false`.
  - Non-participants attempting to join TEAM_ALPHA / TEAM_BETA are returned to
    TEAM_SPECTATOR with a private notice.
  - Decisive matches (including forfeits) matching the locked SteamID pair
    increment the running score and announce progress, auto-loading the next
    map in `mapQueue` after a 5s postmatch countdown when a queue is active,
    and resetting on completion, `callvote series bo1`, 120s reconnect grace
    expiry, or 60s empty server.
*/

const String WF_RANKED_SERIES_STATE_FILE = "ranked/series_state.dat";

const int64 WF_RANKED_SERIES_MAX_AGE_SEC = 900;
const int64 WF_RANKED_SERIES_MAX_FUTURE_SEC = 300;
const int64 WF_RANKED_SERIES_RECONNECT_GRACE_MS = 120000;
const int64 WF_RANKED_SERIES_EMPTY_RESET_MS = 60000;
const int64 WF_RANKED_SERIES_CHECK_MS = 1000;
const int64 WF_RANKED_SERIES_WARN_COOLDOWN_MS = 1500;
const int64 WF_RANKED_SERIES_NEXT_MAP_DELAY_MS = 5000;

bool g_wfSeriesActive = false;
int g_wfSeriesBestOf = 1;
int g_wfSeriesWinsA = 0;
int g_wfSeriesWinsB = 0;
int g_wfSeriesAdvantageA = 0;
int g_wfSeriesCupMatchId = 0;
int64 g_wfSeriesUpdatedUnix = 0;
String g_wfSeriesSteamIdA = "";
String g_wfSeriesNameA = "";
String g_wfSeriesSteamIdB = "";
String g_wfSeriesNameB = "";
String[] g_wfSeriesMapQueue;
int g_wfSeriesMapIndex = 0;

int64 g_wfSeriesLastCheckTime = 0;
int64 g_wfSeriesEmptySinceTime = -1;
int64 g_wfSeriesMissingSinceTime = -1;
bool g_wfSeriesMatchRecorded = false;
int64 g_wfSeriesNextMapLoadTime = -1;
String g_wfSeriesNextMapTarget = "";
int64[] g_wfSeriesLastKickWarnTime;

// ---------------------------------------------------------------------------
// Helpers & State Persistence
// ---------------------------------------------------------------------------

int WF_Series_WinsNeeded( int bestOf )
{
    return ( bestOf / 2 ) + 1;
}

bool WF_Series_IsValidBestOf( int bestOf )
{
    return bestOf == 1 || bestOf == 3 || bestOf == 5 || bestOf == 7;
}

bool WF_Series_IsActiveForCupMatch( int cupMatchId )
{
    return g_wfSeriesActive && cupMatchId > 0 && g_wfSeriesCupMatchId == cupMatchId;
}

String WF_Series_SanitizeQuotedName( const String &in rawName )
{
    String outStr = "";
    uint length = rawName.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = rawName[i];
        if ( ch < 32 || ch == 127 )
            continue;
        if ( ch == 34 ) // '"'
            outStr += "'";
        else
            outStr += rawName.substr( i, 1 );
    }

    outStr = WF_Ranked_TruncateUtf8( outStr, 64 );
    if ( outStr.empty() )
        return "Player";
    return outStr;
}

void WF_Series_ApplyRemainingMaplist()
{
    if ( g_wfSeriesMapQueue.length() == 0 )
        return;

    int startIdx = g_wfSeriesMapIndex;
    if ( startIdx < 0 )
        startIdx = 0;

    String joined = "";
    for ( uint i = uint( startIdx ); i < g_wfSeriesMapQueue.length(); i++ )
    {
        String m = g_wfSeriesMapQueue[i];
        if ( m.empty() )
            continue;
        if ( !joined.empty() )
            joined += " ";
        joined += m;
    }

    if ( !joined.empty() )
    {
        Cvar maplistCvar( "g_maplist", "", 0 );
        maplistCvar.set( joined );
        Cvar mapPoolCvar( "g_map_pool", "", 0 );
        mapPoolCvar.set( joined );
        Cvar enforceCvar( "g_enforce_map_pool", "0", 0 );
        enforceCvar.set( "1" );
    }
}

void WF_Series_ResetMemory()
{
    g_wfSeriesActive = false;
    g_wfSeriesBestOf = 1;
    g_wfSeriesWinsA = 0;
    g_wfSeriesWinsB = 0;
    g_wfSeriesAdvantageA = 0;
    g_wfSeriesCupMatchId = 0;
    g_wfSeriesUpdatedUnix = 0;
    g_wfSeriesSteamIdA = "";
    g_wfSeriesNameA = "";
    g_wfSeriesSteamIdB = "";
    g_wfSeriesNameB = "";
    g_wfSeriesMapQueue.resize( 0 );
    g_wfSeriesMapIndex = 0;
    g_wfSeriesEmptySinceTime = -1;
    g_wfSeriesMatchRecorded = false;
    g_wfSeriesNextMapLoadTime = -1;
    g_wfSeriesNextMapTarget = "";
}

void WF_Series_SaveState()
{
    String content = "SERIES "
        + g_wfSeriesBestOf + " "
        + g_wfSeriesWinsA + " "
        + g_wfSeriesWinsB + " "
        + g_wfSeriesAdvantageA + " "
        + g_wfSeriesCupMatchId + " "
        + g_wfSeriesUpdatedUnix + " "
        + g_wfSeriesSteamIdA + " \"" + WF_Series_SanitizeQuotedName( g_wfSeriesNameA ) + "\" "
        + g_wfSeriesSteamIdB + " \"" + WF_Series_SanitizeQuotedName( g_wfSeriesNameB ) + "\"\n";

    if ( g_wfSeriesMapQueue.length() > 0 )
    {
        content += "MAPS " + g_wfSeriesMapIndex;
        for ( uint i = 0; i < g_wfSeriesMapQueue.length(); i++ )
            content += " " + g_wfSeriesMapQueue[i];
        content += "\n";
    }

    G_WriteFile( WF_RANKED_SERIES_STATE_FILE, content );
}

void WF_Series_ClearState()
{
    if ( g_wfSeriesCupMatchId > 0 )
    {
        Cvar lastDoneCvar( "wf_ranked_last_completed_cup_match_id", "0", 0 );
        lastDoneCvar.set( "" + g_wfSeriesCupMatchId );
    }
    WF_Series_ResetMemory();
    g_wfSeriesMissingSinceTime = -1;
    gametype.hasChallengersQueue = true;
    G_WriteFile( WF_RANKED_SERIES_STATE_FILE, "NONE\n" );
    if ( !g_wfActiveMappoolSlug.empty() )
    {
        int poolIdx = WF_Mappools_FindIndex( g_wfActiveMappoolSlug );
        if ( poolIdx >= 0 )
            WF_Mappools_ApplyPool( poolIdx, false );
    }
}

void WF_Series_LoadState()
{
    WF_Series_ResetMemory();

    if ( !G_FileExists( WF_RANKED_SERIES_STATE_FILE ) )
    {
        gametype.hasChallengersQueue = true;
        return;
    }

    const String @text = @G_LoadFile( WF_RANKED_SERIES_STATE_FILE );
    if ( @text == null )
    {
        gametype.hasChallengersQueue = true;
        return;
    }

    uint cursor = 0;
    uint nextCursor = 0;
    String line;
    if ( !WF_Ranked_NextLine( text, cursor, nextCursor, line ) )
    {
        gametype.hasChallengersQueue = true;
        return;
    }
    cursor = nextCursor;

    String tag = line.getToken( 0 );
    if ( tag != "SERIES" )
    {
        gametype.hasChallengersQueue = true;
        return;
    }

    int bestOf = line.getToken( 1 ).toInt();
    int winsA = line.getToken( 2 ).toInt();
    int winsB = line.getToken( 3 ).toInt();
    int advantageA = 0;
    int cupMatchId = 0;
    int64 updatedUnix = 0;
    String steamIdA = "";
    String nameA = "";
    String steamIdB = "";
    String nameB = "";

    // Support both Phase 6B 11-token format and legacy 9-token format cleanly.
    String tok7 = line.getToken( 7 );
    if ( WF_Ranked_IsValidSteamId64( tok7 ) )
    {
        advantageA = line.getToken( 4 ).toInt();
        cupMatchId = line.getToken( 5 ).toInt();
        updatedUnix = WF_Ranked_ParseInt64( line.getToken( 6 ) );
        steamIdA = tok7;
        nameA = line.getToken( 8 );
        steamIdB = line.getToken( 9 );
        nameB = line.getToken( 10 );
    }
    else
    {
        updatedUnix = WF_Ranked_ParseInt64( line.getToken( 4 ) );
        steamIdA = line.getToken( 5 );
        nameA = line.getToken( 6 );
        steamIdB = line.getToken( 7 );
        nameB = line.getToken( 8 );
    }

    String[] loadedMaps;
    int loadedMapIndex = 0;
    String mapsLine;
    if ( WF_Ranked_NextLine( text, cursor, nextCursor, mapsLine ) )
    {
        if ( mapsLine.getToken( 0 ) == "MAPS" )
        {
            loadedMapIndex = mapsLine.getToken( 1 ).toInt();
            if ( loadedMapIndex < 0 )
                loadedMapIndex = 0;
            uint tokIdx = 2;
            while ( true )
            {
                String tokMap = mapsLine.getToken( tokIdx ).tolower();
                if ( tokMap.empty() )
                    break;
                tokIdx++;
                if ( WF_Mappools_IsValidMapSlug( tokMap ) )
                {
                    uint pos = loadedMaps.length();
                    loadedMaps.resize( pos + 1 );
                    loadedMaps[pos] = tokMap;
                }
            }
        }
    }

    int64 ageSec = localTime - updatedUnix;
    int winsNeeded = WF_Series_WinsNeeded( bestOf );
    bool bestOfAllowed = ( bestOf == 3 || bestOf == 5 || bestOf == 7 )
        || ( bestOf == 1 && ( cupMatchId > 0 || loadedMaps.length() > 0 ) );
    bool valid = bestOfAllowed
        && ( advantageA == 0 || advantageA == 1 )
        && cupMatchId >= 0
        && winsA >= 0 && winsB >= 0
        && winsA < winsNeeded && winsB < winsNeeded
        && updatedUnix > 0
        && ageSec <= WF_RANKED_SERIES_MAX_AGE_SEC
        && ageSec >= -WF_RANKED_SERIES_MAX_FUTURE_SEC
        && WF_Ranked_IsValidSteamId64( steamIdA )
        && WF_Ranked_IsValidSteamId64( steamIdB )
        && steamIdA != steamIdB;

    if ( !valid )
    {
        G_Print( "[warfork-ranked] Clearing expired or invalid series_state.dat\n" );
        WF_Series_ClearState();
        return;
    }

    g_wfSeriesActive = true;
    g_wfSeriesBestOf = bestOf;
    g_wfSeriesWinsA = winsA;
    g_wfSeriesWinsB = winsB;
    g_wfSeriesAdvantageA = advantageA;
    g_wfSeriesCupMatchId = cupMatchId;
    g_wfSeriesUpdatedUnix = updatedUnix;
    g_wfSeriesSteamIdA = steamIdA;
    g_wfSeriesNameA = WF_Series_SanitizeQuotedName( nameA );
    g_wfSeriesSteamIdB = steamIdB;
    g_wfSeriesNameB = WF_Series_SanitizeQuotedName( nameB );
    g_wfSeriesMapQueue = loadedMaps;
    g_wfSeriesMapIndex = loadedMapIndex;
    gametype.hasChallengersQueue = false;

    if ( g_wfSeriesMapQueue.length() > 0 )
        WF_Series_ApplyRemainingMaplist();

    G_Print( "[warfork-ranked] Restored active Bo" + g_wfSeriesBestOf + " series: "
        + g_wfSeriesNameA + " " + g_wfSeriesWinsA + " - " + g_wfSeriesWinsB + " " + g_wfSeriesNameB
        + " (cupMatchId=" + g_wfSeriesCupMatchId + ", maps=" + g_wfSeriesMapQueue.length()
        + ", idx=" + g_wfSeriesMapIndex + ")\n" );
}

// Public API called by `ranked_veto.as` when a veto completes or when a
// pre-vetoed Discord cup assignment is locked in.
void WF_Series_StartWithQueue(
    int bestOf,
    int advantageA,
    int cupMatchId,
    const String &in steamIdA,
    const String &in nameA,
    const String &in steamIdB,
    const String &in nameB,
    const String[] &in mapQueue )
{
    if ( !WF_Series_IsValidBestOf( bestOf ) )
        return;
    if ( !WF_Ranked_IsValidSteamId64( steamIdA ) || !WF_Ranked_IsValidSteamId64( steamIdB ) || steamIdA == steamIdB )
        return;

    int cleanAdv = ( advantageA == 1 && bestOf >= 3 ) ? 1 : 0;

    WF_Series_ResetMemory();
    g_wfSeriesActive = true;
    g_wfSeriesBestOf = bestOf;
    g_wfSeriesAdvantageA = cleanAdv;
    g_wfSeriesWinsA = cleanAdv;
    g_wfSeriesWinsB = 0;
    g_wfSeriesCupMatchId = ( cupMatchId > 0 ) ? cupMatchId : 0;
    g_wfSeriesUpdatedUnix = localTime;
    g_wfSeriesSteamIdA = steamIdA;
    g_wfSeriesNameA = WF_Series_SanitizeQuotedName( nameA );
    g_wfSeriesSteamIdB = steamIdB;
    g_wfSeriesNameB = WF_Series_SanitizeQuotedName( nameB );
    g_wfSeriesMapIndex = 0;

    for ( uint i = 0; i < mapQueue.length(); i++ )
    {
        String slug = mapQueue[i].tolower();
        if ( WF_Mappools_IsValidMapSlug( slug ) )
        {
            uint pos = g_wfSeriesMapQueue.length();
            g_wfSeriesMapQueue.resize( pos + 1 );
            g_wfSeriesMapQueue[pos] = slug;
        }
    }

    gametype.hasChallengersQueue = false;
    WF_Series_SaveState();
    WF_Series_ApplyRemainingMaplist();

    G_Print( "[warfork-ranked] Started queued Bo" + g_wfSeriesBestOf + " series (advA="
        + g_wfSeriesAdvantageA + ", cupMatchId=" + g_wfSeriesCupMatchId
        + ", maps=" + g_wfSeriesMapQueue.length() + "): "
        + g_wfSeriesNameA + " vs " + g_wfSeriesNameB + "\n" );
}

bool WF_Series_IsParticipantSteamId( const String &in steamId )
{
    if ( !g_wfSeriesActive || steamId.empty() )
        return false;
    return steamId == g_wfSeriesSteamIdA || steamId == g_wfSeriesSteamIdB;
}

void WF_Series_ResetKickCooldowns()
{
    g_wfSeriesLastKickWarnTime.resize( maxClients );
    for ( int i = 0; i < maxClients; i++ )
        g_wfSeriesLastKickWarnTime[i] = -10000;
}

// ---------------------------------------------------------------------------
// Initialization & Lifecycle Hooks
// ---------------------------------------------------------------------------

void WF_Ranked_Series_Init()
{
    g_wfSeriesLastCheckTime = 0;
    WF_Series_ResetKickCooldowns();

    G_RegisterCallvote( "series", "bo1, bo3, bo5, or bo7", "text", "Switch between Bo1, Bo3, Bo5, and Bo7 with the current duel participants" );
    G_RegisterCommand( "series" );

    WF_Series_LoadState();
}

void WF_Ranked_Series_OnSpawnGametype()
{
    g_wfSeriesLastCheckTime = 0;
    g_wfSeriesEmptySinceTime = -1;
    g_wfSeriesMatchRecorded = false;
    g_wfSeriesNextMapLoadTime = -1;
    g_wfSeriesNextMapTarget = "";
    WF_Series_ResetKickCooldowns();

    WF_Series_LoadState();
}

void WF_Ranked_Series_OnMatchStart()
{
    g_wfSeriesMatchRecorded = false;
    g_wfSeriesNextMapLoadTime = -1;
    g_wfSeriesNextMapTarget = "";
}

// Returns false when a non-participant tried to join TEAM_ALPHA / TEAM_BETA
// during an active series so GT_PlayerRespawn can abort early.
bool WF_Ranked_Series_CheckTeamJoin( Entity @ent, int old_team, int new_team )
{
    if ( !g_wfSeriesActive || @ent == null || @ent.client == null )
        return true;

    if ( new_team != TEAM_ALPHA && new_team != TEAM_BETA )
        return true;

    if ( !ent.client.isBot() )
    {
        String steamId = WF_Ranked_ExtractSteamId( @ent.client );
        if ( WF_Series_IsParticipantSteamId( steamId ) )
            return true;
    }

    int slot = ent.playerNum;
    int64 nowMono = WF_Ranked_GetMonoClockMs();
    if ( slot >= 0 && uint( slot ) < g_wfSeriesLastKickWarnTime.length() )
    {
        if ( nowMono - g_wfSeriesLastKickWarnTime[slot] >= WF_RANKED_SERIES_WARN_COOLDOWN_MS )
        {
            g_wfSeriesLastKickWarnTime[slot] = nowMono;
            G_CmdExecute( "putteam " + slot + " spec\n" );
            G_PrintMsg( ent, "^3[SERIES]^7 A Bo" + g_wfSeriesBestOf + " series is active ("
                + g_wfSeriesNameA + "^7 vs " + g_wfSeriesNameB + "^7). Players are locked.\n" );
        }
    }

    return false;
}

void WF_Ranked_Series_OnMatchEnd()
{
    if ( !g_wfSeriesActive || g_wfSeriesMatchRecorded )
        return;

    if ( !g_wfRankedTeam0.active || !g_wfRankedTeam1.active )
        return;

    if ( g_wfRankedTeam0.isBot || g_wfRankedTeam1.isBot )
        return;

    String sid0 = g_wfRankedTeam0.steamId;
    String sid1 = g_wfRankedTeam1.steamId;
    if ( sid0.empty() || sid1.empty() )
        return;

    bool normalOrder = ( sid0 == g_wfSeriesSteamIdA && sid1 == g_wfSeriesSteamIdB );
    bool swappedOrder = ( sid0 == g_wfSeriesSteamIdB && sid1 == g_wfSeriesSteamIdA );
    if ( !normalOrder && !swappedOrder )
        return;

    int winnerTeamSlot = -1;
    if ( g_wfRankedForfeit && ( g_wfRankedForfeitWinnerTeam == 0 || g_wfRankedForfeitWinnerTeam == 1 ) )
    {
        winnerTeamSlot = g_wfRankedForfeitWinnerTeam;
    }
    else if ( g_wfRankedTeam0.score > g_wfRankedTeam1.score )
    {
        winnerTeamSlot = 0;
    }
    else if ( g_wfRankedTeam1.score > g_wfRankedTeam0.score )
    {
        winnerTeamSlot = 1;
    }
    else
    {
        return; // draw does not advance series score
    }

    g_wfSeriesMatchRecorded = true;

    if ( normalOrder )
    {
        if ( !g_wfRankedTeam0.rawName.empty() )
            g_wfSeriesNameA = WF_Series_SanitizeQuotedName( g_wfRankedTeam0.rawName );
        if ( !g_wfRankedTeam1.rawName.empty() )
            g_wfSeriesNameB = WF_Series_SanitizeQuotedName( g_wfRankedTeam1.rawName );
        if ( winnerTeamSlot == 0 )
            g_wfSeriesWinsA++;
        else
            g_wfSeriesWinsB++;
    }
    else
    {
        if ( !g_wfRankedTeam1.rawName.empty() )
            g_wfSeriesNameA = WF_Series_SanitizeQuotedName( g_wfRankedTeam1.rawName );
        if ( !g_wfRankedTeam0.rawName.empty() )
            g_wfSeriesNameB = WF_Series_SanitizeQuotedName( g_wfRankedTeam0.rawName );
        if ( winnerTeamSlot == 1 )
            g_wfSeriesWinsA++;
        else
            g_wfSeriesWinsB++;
    }

    g_wfSeriesUpdatedUnix = localTime;
    int winsNeeded = WF_Series_WinsNeeded( g_wfSeriesBestOf );

    if ( g_wfSeriesWinsA >= winsNeeded || g_wfSeriesWinsB >= winsNeeded )
    {
        String winnerName = ( g_wfSeriesWinsA >= winsNeeded ) ? g_wfSeriesNameA : g_wfSeriesNameB;
        int winScore = ( g_wfSeriesWinsA >= winsNeeded ) ? g_wfSeriesWinsA : g_wfSeriesWinsB;
        int loseScore = ( g_wfSeriesWinsA >= winsNeeded ) ? g_wfSeriesWinsB : g_wfSeriesWinsA;
        int completedBestOf = g_wfSeriesBestOf;

        WF_Ranked_PrintChunked( null,
            "^2[SERIES COMPLETE]^7 " + winnerName + "^7 wins the Bo" + completedBestOf
            + " (" + winScore + " - " + loseScore + ")! Returning to Bo1.\n" );
        WF_Series_ClearState();
    }
    else if ( g_wfSeriesMapQueue.length() > 0 && g_wfSeriesMapIndex + 1 < int( g_wfSeriesMapQueue.length() ) )
    {
        g_wfSeriesMapIndex++;
        String nextMap = g_wfSeriesMapQueue[uint( g_wfSeriesMapIndex )];
        WF_Series_SaveState();
        WF_Series_ApplyRemainingMaplist();

        g_wfSeriesNextMapTarget = nextMap;
        g_wfSeriesNextMapLoadTime = WF_Ranked_GetMonoClockMs() + WF_RANKED_SERIES_NEXT_MAP_DELAY_MS;

        WF_Ranked_PrintChunked( null,
            "^2[SERIES Bo" + g_wfSeriesBestOf + "]^7 "
            + g_wfSeriesNameA + "^7 " + g_wfSeriesWinsA + " - " + g_wfSeriesWinsB + " " + g_wfSeriesNameB
            + "^7 — Next map: ^3" + nextMap + "^7 (loading in 5s)\n" );
    }
    else
    {
        WF_Series_SaveState();
        WF_Ranked_PrintChunked( null,
            "^2[SERIES Bo" + g_wfSeriesBestOf + "]^7 "
            + g_wfSeriesNameA + "^7 " + g_wfSeriesWinsA + " - " + g_wfSeriesWinsB + " " + g_wfSeriesNameB
            + "^7 — callvote map <next> to continue\n" );
    }
}

void WF_Ranked_Series_OnThink()
{
    if ( !g_wfSeriesActive )
        return;

    int64 nowMono = WF_Ranked_GetMonoClockMs();

    // Auto-load next map in mapQueue once the 5s postmatch countdown completes.
    if ( g_wfSeriesNextMapLoadTime >= 0 && !g_wfSeriesNextMapTarget.empty() )
    {
        if ( nowMono >= g_wfSeriesNextMapLoadTime )
        {
            String targetMap = g_wfSeriesNextMapTarget;
            g_wfSeriesNextMapLoadTime = -1;
            g_wfSeriesNextMapTarget = "";
            if ( WF_Mappools_IsValidMapSlug( targetMap ) )
            {
                G_Print( "[warfork-ranked] Auto-loading next series map: " + targetMap + "\n" );
                G_CmdExecute( "map " + targetMap + "\n" );
            }
            return;
        }
    }

    if ( nowMono - g_wfSeriesLastCheckTime < WF_RANKED_SERIES_CHECK_MS )
        return;
    g_wfSeriesLastCheckTime = nowMono;

    gametype.hasChallengersQueue = false;

    int humanCount = 0;
    bool hasA = false;
    bool hasB = false;

    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c == null || c.state() < CS_CONNECTED )
            continue;

        Entity @ent = @c.getEnt();
        if ( c.isBot() )
        {
            if ( @ent != null && ( ent.team == TEAM_ALPHA || ent.team == TEAM_BETA ) )
                WF_Ranked_Series_CheckTeamJoin( @ent, ent.team, ent.team );
            continue;
        }

        humanCount++;
        String sid = WF_Ranked_ExtractSteamId( @c );
        if ( sid == g_wfSeriesSteamIdA )
            hasA = true;
        else if ( sid == g_wfSeriesSteamIdB )
            hasB = true;
        else if ( @ent != null && ( ent.team == TEAM_ALPHA || ent.team == TEAM_BETA ) )
            WF_Ranked_Series_CheckTeamJoin( @ent, ent.team, ent.team );
    }

    if ( humanCount == 0 )
    {
        if ( g_wfSeriesEmptySinceTime < 0 )
        {
            g_wfSeriesEmptySinceTime = nowMono;
        }
        else if ( nowMono - g_wfSeriesEmptySinceTime >= WF_RANKED_SERIES_EMPTY_RESET_MS )
        {
            G_Print( "[warfork-ranked] Server empty for 60s; expiring active Bo" + g_wfSeriesBestOf + " series.\n" );
            WF_Series_ClearState();
            return;
        }
    }
    else
    {
        g_wfSeriesEmptySinceTime = -1;
    }

    // S9-04: Track monotonic absence duration instead of total map levelTime,
    // and never expire the series mid-PLAYTIME before WF_Ranked_Series_OnMatchEnd() records it.
    if ( match.getState() >= MATCH_STATE_PLAYTIME )
    {
        g_wfSeriesMissingSinceTime = -1;
        return;
    }

    if ( !hasA || !hasB )
    {
        if ( g_wfSeriesMissingSinceTime < 0 )
        {
            g_wfSeriesMissingSinceTime = nowMono;
        }
        else if ( nowMono - g_wfSeriesMissingSinceTime >= WF_RANKED_SERIES_RECONNECT_GRACE_MS )
        {
            WF_Ranked_PrintChunked( null,
                "^3[SERIES]^7 Series participant absent after 120s reconnect grace; returning to Bo1.\n" );
            WF_Series_ClearState();
        }
    }
    else
    {
        g_wfSeriesMissingSinceTime = -1;
    }
}

// ---------------------------------------------------------------------------
// Callvote & Console Command Handlers
// ---------------------------------------------------------------------------

int WF_Series_ParseModeBestOf( const String &in mode )
{
    if ( mode == "bo1" ) return 1;
    if ( mode == "bo3" ) return 3;
    if ( mode == "bo5" ) return 5;
    if ( mode == "bo7" ) return 7;
    return -1;
}

bool WF_Ranked_Series_OnVoteValidate( Client @client, const String &in argsString )
{
    String mode = argsString.getToken( 1 ).tolower();
    Entity @callerEnt = ( @client != null ) ? @client.getEnt() : null;
    int targetBestOf = WF_Series_ParseModeBestOf( mode );

    if ( targetBestOf < 0 )
    {
        if ( @callerEnt != null )
            G_PrintMsg( callerEnt, "^3[SERIES]^7 Usage: callvote series <bo1|bo3|bo5|bo7>\n" );
        return false;
    }

    if ( targetBestOf == 1 )
    {
        if ( !g_wfSeriesActive )
        {
            if ( @callerEnt != null )
                G_PrintMsg( callerEnt, "^3[SERIES]^7 No active series to cancel.\n" );
            return false;
        }
        return true;
    }

    if ( g_wfSeriesActive && g_wfSeriesBestOf == targetBestOf )
    {
        if ( @callerEnt != null )
            G_PrintMsg( callerEnt, "^3[SERIES]^7 Already playing a Bo" + targetBestOf + " series.\n" );
        return false;
    }

    Team @alpha = @G_GetTeam( TEAM_ALPHA );
    Team @beta = @G_GetTeam( TEAM_BETA );
    Entity @entA = ( @alpha != null ) ? @alpha.ent( 0 ) : null;
    Entity @entB = ( @beta != null ) ? @beta.ent( 0 ) : null;

    if ( @entA == null || @entA.client == null || @entB == null || @entB.client == null
        || entA.client.isBot() || entB.client.isBot() )
    {
        if ( @callerEnt != null )
            G_PrintMsg( callerEnt, "^3[SERIES]^7 Two active human players are required in the arena for Bo" + targetBestOf + ".\n" );
        return false;
    }

    String sidA = WF_Ranked_ExtractSteamId( @entA.client );
    String sidB = WF_Ranked_ExtractSteamId( @entB.client );
    if ( sidA.empty() || sidB.empty() || sidA == sidB )
    {
        if ( @callerEnt != null )
            G_PrintMsg( callerEnt, "^3[SERIES]^7 Both duelists must have verified distinct SteamIDs for Bo" + targetBestOf + ".\n" );
        return false;
    }

    return true;
}

bool WF_Ranked_Series_OnVotePassed( Client @client, const String &in argsString )
{
    String mode = argsString.getToken( 1 ).tolower();
    int targetBestOf = WF_Series_ParseModeBestOf( mode );

    if ( targetBestOf == 1 )
    {
        WF_Series_ClearState();
        WF_Ranked_PrintChunked( null, "^3[SERIES]^7 Series cancelled; returning to standard Bo1.\n" );
        return true;
    }

    if ( targetBestOf != 3 && targetBestOf != 5 && targetBestOf != 7 )
        return false;

    Team @alpha = @G_GetTeam( TEAM_ALPHA );
    Team @beta = @G_GetTeam( TEAM_BETA );
    Entity @entA = ( @alpha != null ) ? @alpha.ent( 0 ) : null;
    Entity @entB = ( @beta != null ) ? @beta.ent( 0 ) : null;

    if ( @entA == null || @entA.client == null || @entB == null || @entB.client == null
        || entA.client.isBot() || entB.client.isBot() )
    {
        WF_Ranked_PrintChunked( null, "^3[SERIES]^7 Could not start Bo" + targetBestOf + ": two human players must be in the arena.\n" );
        return true;
    }

    String sidA = WF_Ranked_ExtractSteamId( @entA.client );
    String sidB = WF_Ranked_ExtractSteamId( @entB.client );
    if ( sidA.empty() || sidB.empty() || sidA == sidB )
    {
        WF_Ranked_PrintChunked( null, "^3[SERIES]^7 Could not start Bo" + targetBestOf + ": verified distinct SteamIDs required.\n" );
        return true;
    }

    WF_Series_ResetMemory();
    g_wfSeriesActive = true;
    g_wfSeriesBestOf = targetBestOf;
    g_wfSeriesWinsA = 0;
    g_wfSeriesWinsB = 0;
    g_wfSeriesAdvantageA = 0;
    g_wfSeriesCupMatchId = 0;
    g_wfSeriesUpdatedUnix = localTime;
    g_wfSeriesSteamIdA = sidA;
    g_wfSeriesNameA = WF_Series_SanitizeQuotedName( entA.client.name );
    g_wfSeriesSteamIdB = sidB;
    g_wfSeriesNameB = WF_Series_SanitizeQuotedName( entB.client.name );
    gametype.hasChallengersQueue = false;

    WF_Series_SaveState();

    int winsNeeded = WF_Series_WinsNeeded( targetBestOf );
    WF_Ranked_PrintChunked( null,
        "^2[SERIES]^7 Switched to Bo" + targetBestOf + ": "
        + g_wfSeriesNameA + "^7 vs " + g_wfSeriesNameB
        + "^7 (First to " + winsNeeded + "). Players locked across map changes.\n" );
    return true;
}

void WF_Ranked_Series_OnCommand( Client @client )
{
    if ( @client == null )
        return;

    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    if ( !g_wfSeriesActive )
    {
        WF_Ranked_PrintChunked( ent,
            "^5[SERIES]^7 Standard Bo1 (no active series). Use ^3callvote series bo3^7, ^3bo5^7, or ^3bo7^7 to lock a series.\n" );
        return;
    }

    int winsNeeded = WF_Series_WinsNeeded( g_wfSeriesBestOf );
    String advTag = ( g_wfSeriesAdvantageA == 1 ) ? " ^6[1-0 UB Adv]^7" : "";
    String msg = "^2[SERIES Bo" + g_wfSeriesBestOf + "]^7 "
        + g_wfSeriesNameA + "^7 " + g_wfSeriesWinsA + " - " + g_wfSeriesWinsB + " " + g_wfSeriesNameB
        + "^7 (First to " + winsNeeded + ")" + advTag + "\n";

    if ( g_wfSeriesMapQueue.length() > 0 )
    {
        msg += "  ^5Map Order:^7 ";
        for ( uint i = 0; i < g_wfSeriesMapQueue.length(); i++ )
        {
            if ( i > 0 )
                msg += " -> ";
            if ( int( i ) == g_wfSeriesMapIndex )
                msg += "^2[" + g_wfSeriesMapQueue[i] + "]^7";
            else if ( int( i ) < g_wfSeriesMapIndex )
                msg += "^9" + g_wfSeriesMapQueue[i] + "^7";
            else
                msg += g_wfSeriesMapQueue[i];
        }
        msg += "\n";
    }

    msg += "^9  Use ^3callvote series bo1^9 to cancel and restore challenger queue.^7\n";
    WF_Ranked_PrintChunked( ent, msg );
}
