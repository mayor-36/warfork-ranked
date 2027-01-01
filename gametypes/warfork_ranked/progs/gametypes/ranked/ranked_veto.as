/*
Warfork Ranked — In-Game Coin-Toss Map Veto & Cup Assignment Sync (AngelScript)
License: MIT

Reads atomic flat files written by `warfork-ranked-sidecar` in `basewf/ranked/`:
  - `ranked/cup_assignment.ver`
  - `ranked/cup_assignment.dat`

Supports two operating modes:
  1. Pre-vetoed Discord cup match (`vetoStatus == "completed"` with `PICKED` maps):
     Automatically locks the two assigned duelists into `ranked_series` with
     `p1Advantage` and the ordered `PICKED` map queue once both join the arena.
  2. In-game coin-toss map veto (cup `vetoStatus == "pending"` with
     `vetoVenue != "discord_only"`, OR standalone `callvote veto <ban_first|pick_first> [bo1|bo3|bo5|bo7]`):
     - Locks players in warmup (blocks match ready-up / countdown until veto ends).
     - Runs deterministic coin toss and exact `ban_first` / `pick_first` alternating
       sequence matching `packages/shared/src/competitions/veto.ts`.
     - Accepts console commands `ban <map|#>`, `pick <map|#>`, `veto` and chat
       commands `!ban <map|#>`, `!pick <map|#>`, `!veto`.
     - For cup matches (`cupMatchId > 0`), writes JSON event files into
       `ranked/veto_events/{unix}_{cupMatchId}_started.json` and
       `ranked/veto_events/{unix}_{cupMatchId}_completed.json`.
     - On completion, starts `WF_Series_StartWithQueue(...)` and auto-loads Map 1
       after a 5-second countdown.
*/

const String WF_RANKED_CUP_ASSIGN_VER_FILE = "ranked/cup_assignment.ver";
const String WF_RANKED_CUP_ASSIGN_DAT_FILE = "ranked/cup_assignment.dat";
const String WF_RANKED_VETO_EVENTS_DIR = "ranked/veto_events/";

const int64 WF_RANKED_ASSIGN_RELOAD_MS = 1500;
const int64 WF_RANKED_VETO_THINK_MS = 500;
const int64 WF_RANKED_VETO_REMINDER_MS = 15000;
const int64 WF_RANKED_VETO_MAPLOAD_DELAY_MS = 5000;
const int64 WF_RANKED_VETO_WARN_COOLDOWN_MS = 1500;

class WfVetoStepRecord
{
    int stepIndex;
    String action;       // "ban" | "pick" | "decider"
    String actor;        // "A" | "B" | "auto"
    String actorSteamId; // "" for auto
    String mapSlug;
    String atIso;
}

class WfCupAssignment
{
    bool active;
    int cupMatchId;
    int competitionId;
    int bestOf;
    int p1Advantage;
    String vetoMode;    // "none" | "ban_first" | "pick_first"
    String vetoVenue;   // "either" | "discord_only" | "ingame_only"
    String vetoStatus;  // "pending" | "in_progress" | "completed"
    String p1SteamId;
    String p2SteamId;
    String[] poolMaps;
    String[] pickedMaps;

    void reset()
    {
        this.active = false;
        this.cupMatchId = 0;
        this.competitionId = 0;
        this.bestOf = 3;
        this.p1Advantage = 0;
        this.vetoMode = "none";
        this.vetoVenue = "either";
        this.vetoStatus = "pending";
        this.p1SteamId = "";
        this.p2SteamId = "";
        this.poolMaps.resize( 0 );
        this.pickedMaps.resize( 0 );
    }
}

WfCupAssignment g_wfCupAssign;
String g_wfCupAssignVersion = "";
int64 g_wfLastAssignReloadTime = 0;
int64 g_wfLastVetoThinkTime = 0;
int g_wfLastCompletedCupMatchId = 0;
int64 g_wfVetoMissingSinceTime = -1;
int64 g_wfVetoTurnStartedAt = 0;
const int64 WF_RANKED_VETO_ABSENCE_ABORT_MS = 60000;
const int64 WF_RANKED_VETO_TURN_TIMEOUT_MS = 180000;

// Active veto session state
bool g_wfVetoActive = false;
bool g_wfVetoPendingMapLoad = false;
int64 g_wfVetoMapLoadTime = -1;
String g_wfVetoMapLoadTarget = "";
int64 g_wfVetoLastReminderTime = 0;

int g_wfVetoCupMatchId = 0;
int g_wfVetoBestOf = 3;
int g_wfVetoP1Advantage = 0;
int g_wfVetoMaxMaps = 3;
String g_wfVetoMode = "ban_first"; // "ban_first" | "pick_first"

String g_wfVetoP1SteamId = "";
String g_wfVetoP1Name = "";
String g_wfVetoP2SteamId = "";
String g_wfVetoP2Name = "";

String g_wfVetoCoinWinnerSteamId = "";
String g_wfVetoFirstActorSteamId = "";
String g_wfVetoFirstActorName = "";
String g_wfVetoSecondActorSteamId = "";
String g_wfVetoSecondActorName = "";

int g_wfVetoStepIndex = 0;
String[] g_wfVetoPoolMaps;
String[] g_wfVetoRemainingMaps;
String[] g_wfVetoPickedMaps;
String[] g_wfVetoBannedMaps;
WfVetoStepRecord[] g_wfVetoSteps;

const String WF_RANKED_VETO_UI_RML = "ui/porkui/wf_ranked_veto_v1.rml";
const String WF_RANKED_VETO_UI_NAME = "wf_ranked_veto_v1";
const String WF_RANKED_LEVELSHOTS_DIR = "gfx/wf_ranked_levelshots/";
const int64 WF_RANKED_VETO_CS_TICK_MS = 1000;
const int WF_RANKED_MAPVOTE_MAX_MAPS = 16;

int64[] g_wfVetoLastKickWarnTime;
bool[] g_wfVetoUiPushed;
String g_wfVetoLastConfigString = "";
int64 g_wfVetoLastCsTickMono = 0;

// Optional Bo1 post-match map vote state (`wf_ranked_veto_postmatch_vote 1`)
bool g_wfMapVoteActive = false;
String[] g_wfMapVoteCandidates;
int[] g_wfMapVoteChoices;
int64 g_wfMapVoteStartedMono = 0;
int64 g_wfMapVoteDurationMs = 15000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

bool WF_Veto_IsUiEnabled()
{
    Cvar uiCvar( "wf_ranked_veto_ui", "1", 0 );
    return uiCvar.integer != 0;
}

bool WF_Veto_IsPostmatchVoteEnabled()
{
    Cvar mvCvar( "wf_ranked_veto_postmatch_vote", "0", 0 );
    return mvCvar.integer != 0;
}

String WF_Veto_SanitizeCsField( const String &in raw )
{
    String outStr = "";
    uint length = raw.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = raw[i];
        if ( ch < 32 || ch == 127 || ch == 34 || ch == 32 || ch == 9 )
            continue;
        outStr += raw.substr( i, 1 );
    }
    return outStr;
}

String WF_Veto_JoinCsv( const String[] &in items )
{
    if ( items.length() == 0 )
        return "-";
    String outStr = "";
    for ( uint i = 0; i < items.length(); i++ )
    {
        String clean = WF_Veto_SanitizeCsField( items[i] );
        if ( clean.empty() )
            continue;
        if ( !outStr.empty() )
            outStr += ",";
        outStr += clean;
    }
    return outStr.empty() ? "-" : outStr;
}

int WF_Veto_FindClientSlotBySteamId( const String &in steamId )
{
    if ( steamId.empty() )
        return -1;
    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c == null || c.state() < CS_CONNECTED || c.isBot() )
            continue;
        if ( WF_Ranked_ExtractSteamId( @c ) == steamId )
            return i;
    }
    return -1;
}

void WF_Veto_SetConfigStringSafe( const String &in raw )
{
    String clean = "";
    uint length = raw.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = raw[i];
        if ( ch < 32 || ch == 127 )
            continue;
        if ( ch == 34 ) // '"' -> '\''
            clean += "'";
        else
            clean += raw.substr( i, 1 );
    }
    if ( clean.len() > 900 )
        clean = clean.substr( 0, 900 );
    if ( clean != g_wfVetoLastConfigString )
    {
        g_wfVetoLastConfigString = clean;
        G_ConfigString( CS_GENERAL, clean );
    }
}

void WF_Veto_ClearConfigString()
{
    if ( !g_wfVetoLastConfigString.empty() )
    {
        g_wfVetoLastConfigString = "";
        G_ConfigString( CS_GENERAL, "" );
    }
}

void WF_Veto_ResetUiPushed()
{
    g_wfVetoUiPushed.resize( maxClients );
    for ( int i = 0; i < maxClients; i++ )
        g_wfVetoUiPushed[uint( i )] = false;
}

void WF_Veto_CloseUiForAll()
{
    for ( int i = 0; i < maxClients; i++ )
    {
        if ( uint( i ) < g_wfVetoUiPushed.length() && g_wfVetoUiPushed[uint( i )] )
        {
            g_wfVetoUiPushed[uint( i )] = false;
            Client @c = @G_GetClient( i );
            if ( @c != null && c.state() >= CS_SPAWNED && !c.isBot() )
                c.execGameCommand( "menu_close\n" );
        }
    }
    WF_Veto_ClearConfigString();
}

void WF_Veto_PushUiToClient( int slot, Client @c )
{
    if ( !WF_Veto_IsUiEnabled() || @c == null || c.state() < CS_SPAWNED || c.isBot() )
        return;
    if ( slot < 0 || uint( slot ) >= g_wfVetoUiPushed.length() )
        return;
    if ( g_wfVetoUiPushed[uint( slot )] )
        return;
    g_wfVetoUiPushed[uint( slot )] = true;
    c.execGameCommand( "menu_force " + WF_RANKED_VETO_UI_NAME + "\n" );
}

String WF_Veto_BuildLevelshotsCsv( const String[] &in maps )
{
    if ( !WF_Veto_IsUiEnabled() || maps.length() == 0 )
        return "none";

    String outStr = "";
    for ( uint i = 0; i < maps.length(); i++ )
    {
        String cleanSlug = WF_Veto_SanitizeCsField( maps[i].tolower() );
        if ( cleanSlug.empty() )
            continue;
        if ( G_FileExists( WF_RANKED_LEVELSHOTS_DIR + cleanSlug + ".jpg" ) )
        {
            if ( !outStr.empty() )
                outStr += ",";
            outStr += cleanSlug;
        }
    }
    return outStr.empty() ? "none" : outStr;
}

void WF_Veto_PublishConfigString()
{
    if ( g_wfVetoActive )
    {
        int p1Slot = WF_Veto_FindClientSlotBySteamId( g_wfVetoP1SteamId );
        int p2Slot = WF_Veto_FindClientSlotBySteamId( g_wfVetoP2SteamId );
        int turnSlot = WF_Veto_FindClientSlotBySteamId( WF_Veto_CurrentTurnActorSteamId() );
        int secsLeft = int( WF_RANKED_VETO_TURN_TIMEOUT_MS / 1000 );
        if ( g_wfVetoTurnStartedAt > 0 )
        {
            int64 remMs = WF_RANKED_VETO_TURN_TIMEOUT_MS - ( WF_Ranked_GetMonoClockMs() - g_wfVetoTurnStartedAt );
            secsLeft = ( remMs > 0 ) ? int( ( remMs + 999 ) / 1000 ) : 0;
        }
        String cs = "VETO 1 veto "
            + WF_Veto_SanitizeCsField( g_wfVetoMode ) + " "
            + g_wfVetoBestOf + " "
            + WF_Veto_SanitizeCsField( WF_Veto_CurrentTurnAction() ) + " "
            + turnSlot + " "
            + secsLeft + " "
            + p1Slot + " "
            + p2Slot + " "
            + WF_Veto_JoinCsv( g_wfVetoPoolMaps ) + " "
            + WF_Veto_JoinCsv( g_wfVetoBannedMaps ) + " "
            + WF_Veto_JoinCsv( g_wfVetoPickedMaps ) + " "
            + WF_Veto_BuildLevelshotsCsv( g_wfVetoPoolMaps );
        WF_Veto_SetConfigStringSafe( cs );
        return;
    }

    if ( g_wfMapVoteActive )
    {
        int64 remMs = g_wfMapVoteDurationMs - ( WF_Ranked_GetMonoClockMs() - g_wfMapVoteStartedMono );
        int secsLeft = ( remMs > 0 ) ? int( ( remMs + 999 ) / 1000 ) : 0;
        String tallies = "";
        for ( uint m = 0; m < g_wfMapVoteCandidates.length(); m++ )
        {
            int cnt = 0;
            for ( int s = 0; s < maxClients; s++ )
            {
                if ( uint( s ) < g_wfMapVoteChoices.length() && g_wfMapVoteChoices[uint( s )] == int( m ) )
                    cnt++;
            }
            if ( m > 0 )
                tallies += ",";
            tallies += WF_Veto_SanitizeCsField( g_wfMapVoteCandidates[m] ) + ":" + cnt;
        }
        if ( tallies.empty() )
            tallies = "-";

        String cs = "VETO 1 mapvote vote 1 vote -1 "
            + secsLeft + " -1 -1 "
            + WF_Veto_JoinCsv( g_wfMapVoteCandidates ) + " - " + tallies + " "
            + WF_Veto_BuildLevelshotsCsv( g_wfMapVoteCandidates );
        WF_Veto_SetConfigStringSafe( cs );
        return;
    }

    WF_Veto_ClearConfigString();
}

void WF_Veto_ResetSession()
{
    g_wfVetoActive = false;
    g_wfVetoPendingMapLoad = false;
    g_wfVetoMapLoadTime = -1;
    g_wfVetoMapLoadTarget = "";
    g_wfVetoLastReminderTime = 0;
    g_wfVetoCupMatchId = 0;
    g_wfVetoBestOf = 3;
    g_wfVetoP1Advantage = 0;
    g_wfVetoMaxMaps = 3;
    g_wfVetoMode = "ban_first";
    g_wfVetoP1SteamId = "";
    g_wfVetoP1Name = "";
    g_wfVetoP2SteamId = "";
    g_wfVetoP2Name = "";
    g_wfVetoCoinWinnerSteamId = "";
    g_wfVetoFirstActorSteamId = "";
    g_wfVetoFirstActorName = "";
    g_wfVetoSecondActorSteamId = "";
    g_wfVetoSecondActorName = "";
    g_wfVetoStepIndex = 0;
    g_wfVetoPoolMaps.resize( 0 );
    g_wfVetoRemainingMaps.resize( 0 );
    g_wfVetoPickedMaps.resize( 0 );
    g_wfVetoBannedMaps.resize( 0 );
    g_wfVetoSteps.resize( 0 );
    g_wfMapVoteActive = false;
    g_wfMapVoteCandidates.resize( 0 );
    g_wfMapVoteChoices.resize( 0 );
    WF_Veto_CloseUiForAll();
}

void WF_Veto_ResetKickCooldowns()
{
    g_wfVetoLastKickWarnTime.resize( maxClients );
    for ( int i = 0; i < maxClients; i++ )
        g_wfVetoLastKickWarnTime[i] = -10000;
}

int WF_Veto_GetMaxMaps( int bestOf, int p1Advantage )
{
    int m = bestOf - ( ( p1Advantage == 1 ) ? 1 : 0 );
    return m < 1 ? 1 : m;
}

// Mirrors `buildVetoSequence()` in `packages/shared/src/competitions/veto.ts`:
//   totalSteps = P - 1, bansCount = P - M, picksCount = M - 1
//   actor = (stepIndex % 2 == 0) ? "A" : "B"
//   ban_first:  stepIndex < bansCount  ? "ban"  : "pick"
//   pick_first: stepIndex < picksCount ? "pick" : "ban"
String WF_Veto_CurrentTurnAction()
{
    int p = int( g_wfVetoPoolMaps.length() );
    int m = g_wfVetoMaxMaps;
    int bansCount = p - m;
    int picksCount = m - 1;
    if ( g_wfVetoMode == "pick_first" )
        return ( g_wfVetoStepIndex < picksCount ) ? "pick" : "ban";
    return ( g_wfVetoStepIndex < bansCount ) ? "ban" : "pick";
}

String WF_Veto_CurrentTurnActorTag()
{
    return ( ( g_wfVetoStepIndex % 2 ) == 0 ) ? "A" : "B";
}

String WF_Veto_CurrentTurnActorSteamId()
{
    return ( ( g_wfVetoStepIndex % 2 ) == 0 ) ? g_wfVetoFirstActorSteamId : g_wfVetoSecondActorSteamId;
}

String WF_Veto_CurrentTurnActorName()
{
    return ( ( g_wfVetoStepIndex % 2 ) == 0 ) ? g_wfVetoFirstActorName : g_wfVetoSecondActorName;
}

bool WF_Veto_IsParticipantSteamId( const String &in steamId )
{
    if ( !g_wfVetoActive || steamId.empty() )
        return false;
    return steamId == g_wfVetoP1SteamId || steamId == g_wfVetoP2SteamId;
}

bool WF_Ranked_Veto_IsMatchStartBlocked()
{
    return g_wfVetoActive || g_wfVetoPendingMapLoad;
}

Client @WF_Veto_FindArenaClientBySteamId( const String &in steamId )
{
    if ( steamId.empty() )
        return null;

    Team @alpha = @G_GetTeam( TEAM_ALPHA );
    if ( @alpha != null && @alpha.ent( 0 ) != null && @alpha.ent( 0 ).client != null && !alpha.ent( 0 ).client.isBot() )
    {
        if ( WF_Ranked_ExtractSteamId( @alpha.ent( 0 ).client ) == steamId )
            return @alpha.ent( 0 ).client;
    }

    Team @beta = @G_GetTeam( TEAM_BETA );
    if ( @beta != null && @beta.ent( 0 ) != null && @beta.ent( 0 ).client != null && !beta.ent( 0 ).client.isBot() )
    {
        if ( WF_Ranked_ExtractSteamId( @beta.ent( 0 ).client ) == steamId )
            return @beta.ent( 0 ).client;
    }

    return null;
}

void WF_Veto_CollectActivePoolMaps( String[] &out mapsOut )
{
    mapsOut.resize( 0 );

    // Prefer the currently active mappool from ranked_mappools.as.
    int poolIdx = WF_Mappools_FindIndex( g_wfActiveMappoolSlug );
    if ( poolIdx >= 0 )
    {
        WfRankedMappool @pool = @g_wfMappools[uint( poolIdx )];
        for ( uint i = 0; i < pool.maps.length(); i++ )
        {
            String slug = pool.maps[i].tolower();
            if ( WF_Mappools_IsValidMapSlug( slug ) )
            {
                uint pos = mapsOut.length();
                mapsOut.resize( pos + 1 );
                mapsOut[pos] = slug;
            }
        }
        if ( mapsOut.length() > 0 )
            return;
    }

    // Fallback to g_map_pool / g_maplist cvars.
    Cvar mapPoolCvar( "g_map_pool", "", 0 );
    Cvar maplistCvar( "g_maplist", "", 0 );
    String rawList = !mapPoolCvar.string.empty() ? mapPoolCvar.string : maplistCvar.string;
    uint tokIdx = 0;
    while ( true )
    {
        String tok = rawList.getToken( tokIdx ).tolower();
        if ( tok.empty() )
            break;
        tokIdx++;
        if ( !WF_Mappools_IsValidMapSlug( tok ) )
            continue;
        bool dup = false;
        for ( uint j = 0; j < mapsOut.length(); j++ )
        {
            if ( mapsOut[j] == tok )
            {
                dup = true;
                break;
            }
        }
        if ( !dup )
        {
            uint pos = mapsOut.length();
            mapsOut.resize( pos + 1 );
            mapsOut[pos] = tok;
        }
    }
}

String WF_Veto_FormatRemainingList()
{
    String outStr = "";
    for ( uint i = 0; i < g_wfVetoRemainingMaps.length(); i++ )
    {
        if ( i > 0 )
            outStr += "  ";
        outStr += "^3" + ( i + 1 ) + "^7:" + g_wfVetoRemainingMaps[i];
    }
    return outStr;
}

void WF_Veto_AnnounceTurn( bool centerPrint )
{
    if ( !g_wfVetoActive )
        return;

    String action = WF_Veto_CurrentTurnAction();
    String actionUpper = ( action == "ban" ) ? "^1BAN^7" : "^2PICK^7";
    String actorName = WF_Veto_CurrentTurnActorName();

    WF_Ranked_PrintChunked( null,
        "^5[VETO]^7 " + actorName + "^7's turn to " + actionUpper
        + " (use ^3!" + action + " <map|#>^7 or console ^3" + action + " <map|#>^7)\n"
        + "^9  Remaining:^7 " + WF_Veto_FormatRemainingList() + "\n" );

    if ( centerPrint )
    {
        String cp = "MAP VETO\n" + actorName + " to " + ( action == "ban" ? "BAN" : "PICK" )
            + "\nType !" + action + " <map|#>";
        G_CenterPrintMsg( null, cp );
    }
}

// ---------------------------------------------------------------------------
// Sidecar Veto Event JSON Writer (`ranked/veto_events/*.json`)
// ---------------------------------------------------------------------------

void WF_Veto_WriteStartedEvent()
{
    if ( g_wfVetoCupMatchId <= 0 )
        return;

    int64 nowUnix = localTime;
    String json = "{";
    json += "\"eventType\":\"veto_started\"";
    json += ",\"cupMatchId\":" + g_wfVetoCupMatchId;
    json += ",\"coinTossWinnerSteamId\":" + WF_Ranked_JsonString( g_wfVetoCoinWinnerSteamId );
    json += ",\"firstActorSteamId\":" + WF_Ranked_JsonString( g_wfVetoFirstActorSteamId );
    json += ",\"secondActorSteamId\":" + WF_Ranked_JsonString( g_wfVetoSecondActorSteamId );
    json += ",\"occurredAt\":" + WF_Ranked_JsonString( WF_Ranked_FormatIsoUtc( nowUnix ) );
    json += "}\n";

    String filePath = WF_RANKED_VETO_EVENTS_DIR + nowUnix + "_" + g_wfVetoCupMatchId + "_started.json";
    G_WriteFile( filePath, json );
    G_Print( "[warfork-ranked] Wrote veto started event: " + filePath + "\n" );
}

void WF_Veto_WriteCompletedEvent()
{
    if ( g_wfVetoCupMatchId <= 0 )
        return;

    int64 nowUnix = localTime;
    String stepsJson = "[";
    for ( uint i = 0; i < g_wfVetoSteps.length(); i++ )
    {
        if ( i > 0 )
            stepsJson += ",";
        WfVetoStepRecord @s = @g_wfVetoSteps[i];
        stepsJson += "{";
        stepsJson += "\"stepIndex\":" + s.stepIndex;
        stepsJson += ",\"action\":" + WF_Ranked_JsonString( s.action );
        stepsJson += ",\"actor\":" + WF_Ranked_JsonString( s.actor );
        stepsJson += ",\"actorSteamId\":" + WF_Ranked_JsonNullableString( s.actorSteamId );
        stepsJson += ",\"mapSlug\":" + WF_Ranked_JsonString( s.mapSlug );
        if ( !s.atIso.empty() )
            stepsJson += ",\"at\":" + WF_Ranked_JsonString( s.atIso );
        stepsJson += "}";
    }
    stepsJson += "]";

    String pickedJson = "[";
    for ( uint i = 0; i < g_wfVetoPickedMaps.length(); i++ )
    {
        if ( i > 0 )
            pickedJson += ",";
        pickedJson += WF_Ranked_JsonString( g_wfVetoPickedMaps[i] );
    }
    pickedJson += "]";

    String bannedJson = "[";
    for ( uint i = 0; i < g_wfVetoBannedMaps.length(); i++ )
    {
        if ( i > 0 )
            bannedJson += ",";
        bannedJson += WF_Ranked_JsonString( g_wfVetoBannedMaps[i] );
    }
    bannedJson += "]";

    String json = "{";
    json += "\"eventType\":\"veto_completed\"";
    json += ",\"cupMatchId\":" + g_wfVetoCupMatchId;
    json += ",\"coinTossWinnerSteamId\":" + WF_Ranked_JsonString( g_wfVetoCoinWinnerSteamId );
    json += ",\"firstActorSteamId\":" + WF_Ranked_JsonString( g_wfVetoFirstActorSteamId );
    json += ",\"secondActorSteamId\":" + WF_Ranked_JsonString( g_wfVetoSecondActorSteamId );
    json += ",\"steps\":" + stepsJson;
    json += ",\"pickedMaps\":" + pickedJson;
    json += ",\"bannedMaps\":" + bannedJson;
    json += ",\"occurredAt\":" + WF_Ranked_JsonString( WF_Ranked_FormatIsoUtc( nowUnix ) );
    json += "}\n";

    String filePath = WF_RANKED_VETO_EVENTS_DIR + nowUnix + "_" + g_wfVetoCupMatchId + "_completed.json";
    G_WriteFile( filePath, json );
    G_Print( "[warfork-ranked] Wrote veto completed event: " + filePath + "\n" );
}

// ---------------------------------------------------------------------------
// Sidecar Cup Assignment Reader (`ranked/cup_assignment.ver` + `.dat`)
// ---------------------------------------------------------------------------

void WF_Ranked_ReloadCupAssignmentIfChanged( bool force )
{
    if ( !G_FileExists( WF_RANKED_CUP_ASSIGN_DAT_FILE ) )
        return;

    String diskVer = "";
    if ( G_FileExists( WF_RANKED_CUP_ASSIGN_VER_FILE ) )
    {
        const String @verText = @G_LoadFile( WF_RANKED_CUP_ASSIGN_VER_FILE );
        if ( @verText != null )
            diskVer = verText.getToken( 0 );
    }

    if ( !force && !diskVer.empty() && diskVer == g_wfCupAssignVersion )
        return;

    const String @datText = @G_LoadFile( WF_RANKED_CUP_ASSIGN_DAT_FILE );
    if ( @datText == null )
        return;

    WfCupAssignment nextAssign;
    nextAssign.reset();
    String nextVersion = diskVer;

    uint cursor = 0;
    uint nextCursor = 0;
    String line;
    while ( WF_Ranked_NextLine( datText, cursor, nextCursor, line ) )
    {
        cursor = nextCursor;
        String tag = line.getToken( 0 );
        if ( tag.empty() )
            continue;

        if ( tag == "VERSION" )
        {
            String tokVer = line.getToken( 1 );
            if ( !tokVer.empty() )
                nextVersion = tokVer;
        }
        else if ( tag == "NONE" )
        {
            nextAssign.reset();
        }
        else if ( tag == "ASSIGN" )
        {
            int cupMatchId = line.getToken( 1 ).toInt();
            int competitionId = line.getToken( 2 ).toInt();
            int bestOf = line.getToken( 3 ).toInt();
            int p1Advantage = line.getToken( 4 ).toInt();
            String vetoMode = line.getToken( 5 ).tolower();
            String vetoVenue = line.getToken( 6 ).tolower();
            String vetoStatus = line.getToken( 7 ).tolower();
            String p1SteamId = line.getToken( 8 );
            String p2SteamId = line.getToken( 9 );

            bool modeOk = ( vetoMode == "none" || vetoMode == "ban_first" || vetoMode == "pick_first" );
            bool venueOk = ( vetoVenue == "either" || vetoVenue == "discord_only" || vetoVenue == "ingame_only" );
            bool statusOk = ( vetoStatus == "none" || vetoStatus == "pending" || vetoStatus == "in_progress" || vetoStatus == "completed" );
            bool valid = cupMatchId > 0
                && competitionId > 0
                && WF_Series_IsValidBestOf( bestOf )
                && ( p1Advantage == 0 || p1Advantage == 1 )
                && modeOk && venueOk && statusOk
                && WF_Ranked_IsValidSteamId64( p1SteamId )
                && WF_Ranked_IsValidSteamId64( p2SteamId )
                && p1SteamId != p2SteamId;

            if ( valid )
            {
                nextAssign.active = true;
                nextAssign.cupMatchId = cupMatchId;
                nextAssign.competitionId = competitionId;
                nextAssign.bestOf = bestOf;
                nextAssign.p1Advantage = p1Advantage;
                nextAssign.vetoMode = vetoMode;
                nextAssign.vetoVenue = vetoVenue;
                nextAssign.vetoStatus = vetoStatus;
                nextAssign.p1SteamId = p1SteamId;
                nextAssign.p2SteamId = p2SteamId;
            }
        }
        else if ( tag == "POOL" )
        {
            uint tokIdx = 1;
            while ( true )
            {
                String tok = line.getToken( tokIdx ).tolower();
                if ( tok.empty() )
                    break;
                tokIdx++;
                if ( WF_Mappools_IsValidMapSlug( tok ) )
                {
                    uint pos = nextAssign.poolMaps.length();
                    nextAssign.poolMaps.resize( pos + 1 );
                    nextAssign.poolMaps[pos] = tok;
                }
            }
        }
        else if ( tag == "PICKED" )
        {
            uint tokIdx = 1;
            while ( true )
            {
                String tok = line.getToken( tokIdx ).tolower();
                if ( tok.empty() )
                    break;
                tokIdx++;
                if ( WF_Mappools_IsValidMapSlug( tok ) )
                {
                    uint pos = nextAssign.pickedMaps.length();
                    nextAssign.pickedMaps.resize( pos + 1 );
                    nextAssign.pickedMaps[pos] = tok;
                }
            }
        }
    }

    g_wfCupAssign = nextAssign;
    if ( !nextVersion.empty() )
        g_wfCupAssignVersion = nextVersion;

    if ( g_wfCupAssign.active )
    {
        G_Print( "[warfork-ranked] Loaded cup assignment cupMatchId=" + g_wfCupAssign.cupMatchId
            + " Bo" + g_wfCupAssign.bestOf + " mode=" + g_wfCupAssign.vetoMode
            + " venue=" + g_wfCupAssign.vetoVenue + " status=" + g_wfCupAssign.vetoStatus
            + " pool=" + g_wfCupAssign.poolMaps.length()
            + " picked=" + g_wfCupAssign.pickedMaps.length() + "\n" );
    }
}

// ---------------------------------------------------------------------------
// Veto Session Start, Action & Completion
// ---------------------------------------------------------------------------

void WF_Veto_CompleteSession()
{
    g_wfVetoActive = false;
    WF_Veto_CloseUiForAll();

    if ( g_wfVetoCupMatchId > 0 )
    {
        g_wfLastCompletedCupMatchId = g_wfVetoCupMatchId;
        WF_Veto_WriteCompletedEvent();
    }

    WF_Series_StartWithQueue(
        g_wfVetoBestOf,
        g_wfVetoP1Advantage,
        g_wfVetoCupMatchId,
        g_wfVetoP1SteamId,
        g_wfVetoP1Name,
        g_wfVetoP2SteamId,
        g_wfVetoP2Name,
        g_wfVetoPickedMaps );

    String orderText = "";
    for ( uint i = 0; i < g_wfVetoPickedMaps.length(); i++ )
    {
        if ( i > 0 )
            orderText += " -> ";
        bool isDecider = ( i + 1 == g_wfVetoPickedMaps.length() );
        orderText += "^3Map " + ( i + 1 ) + ( isDecider ? " (Decider)" : "" ) + ":^7 " + g_wfVetoPickedMaps[i];
    }

    WF_Ranked_PrintChunked( null,
        "^2[VETO COMPLETE]^7 Final map order: " + orderText + "\n" );

    if ( g_wfVetoPickedMaps.length() > 0 )
    {
        String firstMap = g_wfVetoPickedMaps[0];
        g_wfVetoPendingMapLoad = true;
        g_wfVetoMapLoadTarget = firstMap;
        g_wfVetoMapLoadTime = WF_Ranked_GetMonoClockMs() + WF_RANKED_VETO_MAPLOAD_DELAY_MS;
        WF_Ranked_PrintChunked( null,
            "^2[VETO]^7 Loading Map 1 (^3" + firstMap + "^7) in 5 seconds...\n" );
        G_CenterPrintMsg( null, "VETO COMPLETE\nLoading " + firstMap + " in 5s..." );
    }
}

bool WF_Veto_StartSession(
    int cupMatchId,
    int bestOf,
    int p1Advantage,
    const String &in mode,
    const String &in p1SteamId,
    const String &in p1Name,
    const String &in p2SteamId,
    const String &in p2Name,
    const String[] &in poolMaps )
{
    int maxMaps = WF_Veto_GetMaxMaps( bestOf, p1Advantage );
    if ( int( poolMaps.length() ) < maxMaps )
        return false;

    WF_Veto_ResetSession();
    g_wfVetoActive = true;
    g_wfVetoCupMatchId = cupMatchId;
    g_wfVetoBestOf = bestOf;
    g_wfVetoP1Advantage = ( p1Advantage == 1 ) ? 1 : 0;
    g_wfVetoMaxMaps = maxMaps;
    g_wfVetoMode = ( mode == "pick_first" ) ? "pick_first" : "ban_first";

    g_wfVetoP1SteamId = p1SteamId;
    g_wfVetoP1Name = WF_Series_SanitizeQuotedName( p1Name );
    g_wfVetoP2SteamId = p2SteamId;
    g_wfVetoP2Name = WF_Series_SanitizeQuotedName( p2Name );

    for ( uint i = 0; i < poolMaps.length(); i++ )
    {
        String m = poolMaps[i].tolower();
        uint pos = g_wfVetoPoolMaps.length();
        g_wfVetoPoolMaps.resize( pos + 1 );
        g_wfVetoPoolMaps[pos] = m;

        uint rpos = g_wfVetoRemainingMaps.length();
        g_wfVetoRemainingMaps.resize( rpos + 1 );
        g_wfVetoRemainingMaps[rpos] = m;
    }

    // Coin toss: rand() & 1 determines first actor (Actor A)
    int coin = rand() & 1;
    if ( coin == 0 )
    {
        g_wfVetoCoinWinnerSteamId = g_wfVetoP1SteamId;
        g_wfVetoFirstActorSteamId = g_wfVetoP1SteamId;
        g_wfVetoFirstActorName = g_wfVetoP1Name;
        g_wfVetoSecondActorSteamId = g_wfVetoP2SteamId;
        g_wfVetoSecondActorName = g_wfVetoP2Name;
    }
    else
    {
        g_wfVetoCoinWinnerSteamId = g_wfVetoP2SteamId;
        g_wfVetoFirstActorSteamId = g_wfVetoP2SteamId;
        g_wfVetoFirstActorName = g_wfVetoP2Name;
        g_wfVetoSecondActorSteamId = g_wfVetoP1SteamId;
        g_wfVetoSecondActorName = g_wfVetoP1Name;
    }

    gametype.hasChallengersQueue = false;
    g_wfVetoLastReminderTime = WF_Ranked_GetMonoClockMs();
    g_wfVetoTurnStartedAt = g_wfVetoLastReminderTime;
    g_wfVetoLastCsTickMono = g_wfVetoLastReminderTime;

    WF_Ranked_PrintChunked( null,
        "^5[VETO STARTED]^7 Bo" + g_wfVetoBestOf + " (" + g_wfVetoMode + ") — Coin toss won by ^2"
        + g_wfVetoFirstActorName + "^7 (acts first)!\n" );

    if ( g_wfVetoCupMatchId > 0 )
        WF_Veto_WriteStartedEvent();

    // Edge case: P == 1 -> immediate decider
    if ( g_wfVetoRemainingMaps.length() == 1 )
    {
        String decider = g_wfVetoRemainingMaps[0];
        WfVetoStepRecord decStep;
        decStep.stepIndex = 0;
        decStep.action = "decider";
        decStep.actor = "auto";
        decStep.actorSteamId = "";
        decStep.mapSlug = decider;
        decStep.atIso = WF_Ranked_FormatIsoUtc( localTime );
        g_wfVetoSteps.resize( 1 );
        g_wfVetoSteps[0] = decStep;

        g_wfVetoPickedMaps.resize( 1 );
        g_wfVetoPickedMaps[0] = decider;
        g_wfVetoRemainingMaps.resize( 0 );

        WF_Veto_CompleteSession();
        return true;
    }

    WF_Veto_PublishConfigString();
    int p1Slot = WF_Veto_FindClientSlotBySteamId( g_wfVetoP1SteamId );
    int p2Slot = WF_Veto_FindClientSlotBySteamId( g_wfVetoP2SteamId );
    if ( p1Slot >= 0 )
        WF_Veto_PushUiToClient( p1Slot, @G_GetClient( p1Slot ) );
    if ( p2Slot >= 0 )
        WF_Veto_PushUiToClient( p2Slot, @G_GetClient( p2Slot ) );

    WF_Veto_AnnounceTurn( true );
    return true;
}

void WF_Veto_HandleAction( Client @client, const String &in requestedAction, const String &in rawTarget )
{
    if ( @client == null )
        return;
    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    if ( !g_wfVetoActive )
    {
        G_PrintMsg( ent, "^3[VETO]^7 No map veto is currently active.\n" );
        return;
    }

    String callerSteamId = WF_Ranked_ExtractSteamId( @client );
    String expectedAction = WF_Veto_CurrentTurnAction();
    String expectedSteamId = WF_Veto_CurrentTurnActorSteamId();

    if ( callerSteamId.empty() || callerSteamId != expectedSteamId )
    {
        G_PrintMsg( ent, "^3[VETO]^7 It is ^2" + WF_Veto_CurrentTurnActorName()
            + "^7's turn to " + expectedAction + ".\n" );
        return;
    }

    if ( requestedAction != expectedAction )
    {
        G_PrintMsg( ent, "^3[VETO]^7 This step is a ^2" + expectedAction
            + "^7, not a " + requestedAction + ". Use ^3!" + expectedAction + " <map|#>^7.\n" );
        return;
    }

    String target = rawTarget.tolower();
    if ( target.empty() )
    {
        G_PrintMsg( ent, "^3[VETO]^7 Usage: ^3!" + expectedAction + " <map|#>^7. Remaining: "
            + WF_Veto_FormatRemainingList() + "\n" );
        return;
    }

    int chosenIdx = -1;
    // Check 1-based numeric index first
    bool allDigits = true;
    for ( uint i = 0; i < target.len(); i++ )
    {
        if ( target[i] < 48 || target[i] > 57 )
        {
            allDigits = false;
            break;
        }
    }
    if ( allDigits )
    {
        int num = target.toInt();
        if ( num >= 1 && num <= int( g_wfVetoRemainingMaps.length() ) )
            chosenIdx = num - 1;
    }
    else
    {
        for ( uint i = 0; i < g_wfVetoRemainingMaps.length(); i++ )
        {
            if ( g_wfVetoRemainingMaps[i] == target )
            {
                chosenIdx = int( i );
                break;
            }
        }
    }

    if ( chosenIdx < 0 )
    {
        G_PrintMsg( ent, "^3[VETO]^7 Map '" + rawTarget + "' is not available. Remaining: "
            + WF_Veto_FormatRemainingList() + "\n" );
        return;
    }

    String chosenMap = g_wfVetoRemainingMaps[uint( chosenIdx )];
    String actorTag = WF_Veto_CurrentTurnActorTag();
    String actorName = WF_Veto_CurrentTurnActorName();
    String nowIso = WF_Ranked_FormatIsoUtc( localTime );

    WfVetoStepRecord stepRec;
    stepRec.stepIndex = g_wfVetoStepIndex;
    stepRec.action = expectedAction;
    stepRec.actor = actorTag;
    stepRec.actorSteamId = expectedSteamId;
    stepRec.mapSlug = chosenMap;
    stepRec.atIso = nowIso;

    uint spos = g_wfVetoSteps.length();
    g_wfVetoSteps.resize( spos + 1 );
    g_wfVetoSteps[spos] = stepRec;

    if ( expectedAction == "ban" )
    {
        uint bpos = g_wfVetoBannedMaps.length();
        g_wfVetoBannedMaps.resize( bpos + 1 );
        g_wfVetoBannedMaps[bpos] = chosenMap;
    }
    else
    {
        uint ppos = g_wfVetoPickedMaps.length();
        g_wfVetoPickedMaps.resize( ppos + 1 );
        g_wfVetoPickedMaps[ppos] = chosenMap;
    }

    // Remove chosenMap from remaining list
    String[] nextRemaining;
    for ( uint i = 0; i < g_wfVetoRemainingMaps.length(); i++ )
    {
        if ( int( i ) != chosenIdx )
        {
            uint rpos = nextRemaining.length();
            nextRemaining.resize( rpos + 1 );
            nextRemaining[rpos] = g_wfVetoRemainingMaps[i];
        }
    }
    g_wfVetoRemainingMaps = nextRemaining;
    g_wfVetoStepIndex++;
    g_wfVetoLastReminderTime = WF_Ranked_GetMonoClockMs();
    g_wfVetoTurnStartedAt = g_wfVetoLastReminderTime;

    String verb = ( expectedAction == "ban" ) ? "^1BANNED^7" : "^2PICKED^7";
    WF_Ranked_PrintChunked( null,
        "^5[VETO]^7 " + actorName + "^7 " + verb + " ^3" + chosenMap + "^7\n" );

    // Auto-decider when exactly 1 map remains
    if ( g_wfVetoRemainingMaps.length() == 1 )
    {
        String decider = g_wfVetoRemainingMaps[0];
        WfVetoStepRecord decStep;
        decStep.stepIndex = g_wfVetoStepIndex;
        decStep.action = "decider";
        decStep.actor = "auto";
        decStep.actorSteamId = "";
        decStep.mapSlug = decider;
        decStep.atIso = nowIso;

        uint dpos = g_wfVetoSteps.length();
        g_wfVetoSteps.resize( dpos + 1 );
        g_wfVetoSteps[dpos] = decStep;

        uint pp = g_wfVetoPickedMaps.length();
        g_wfVetoPickedMaps.resize( pp + 1 );
        g_wfVetoPickedMaps[pp] = decider;

        g_wfVetoRemainingMaps.resize( 0 );

        WF_Ranked_PrintChunked( null,
            "^5[VETO]^7 Decider map: ^3" + decider + "^7\n" );
        WF_Veto_CompleteSession();
        return;
    }

    WF_Veto_PublishConfigString();
    WF_Veto_AnnounceTurn( true );
}

void WF_Veto_PureRegisterUiAssets()
{
    if ( !WF_Veto_IsUiEnabled() )
        return;

    if ( G_FileExists( WF_RANKED_VETO_UI_RML ) )
    {
        G_PureFile( WF_RANKED_VETO_UI_RML );
        G_Print( "[warfork-ranked] Registered pure UI overlay: " + WF_RANKED_VETO_UI_RML + "\n" );
    }

    String[] candidateMaps;
    WF_Veto_CollectActivePoolMaps( candidateMaps );
    for ( uint i = 0; i < g_wfMappools.length(); i++ )
    {
        for ( uint j = 0; j < g_wfMappools[i].maps.length(); j++ )
        {
            String m = g_wfMappools[i].maps[j].tolower();
            bool seen = false;
            for ( uint k = 0; k < candidateMaps.length(); k++ )
            {
                if ( candidateMaps[k] == m )
                {
                    seen = true;
                    break;
                }
            }
            if ( !seen && WF_Mappools_IsValidMapSlug( m ) )
            {
                uint pos = candidateMaps.length();
                candidateMaps.resize( pos + 1 );
                candidateMaps[pos] = m;
            }
        }
    }

    for ( uint i = 0; i < candidateMaps.length(); i++ )
    {
        String shotPath = WF_RANKED_LEVELSHOTS_DIR + candidateMaps[i] + ".jpg";
        if ( G_FileExists( shotPath ) )
            G_PureFile( shotPath );
    }
}

void WF_Veto_HandleMapVote( Client @client, const String &in rawTarget )
{
    if ( @client == null )
        return;
    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    if ( !g_wfMapVoteActive )
    {
        G_PrintMsg( ent, "^3[MAP VOTE]^7 No post-match map vote is currently active.\n" );
        return;
    }

    if ( client.isBot() )
        return;

    int slot = ent.playerNum;
    if ( slot < 0 || uint( slot ) >= g_wfMapVoteChoices.length() )
        return;

    String target = rawTarget.tolower();
    int chosenIdx = -1;
    bool allDigits = !target.empty();
    for ( uint i = 0; i < target.len(); i++ )
    {
        if ( target[i] < 48 || target[i] > 57 )
        {
            allDigits = false;
            break;
        }
    }
    if ( allDigits )
    {
        int num = target.toInt();
        if ( num >= 1 && num <= int( g_wfMapVoteCandidates.length() ) )
            chosenIdx = num - 1;
    }
    else
    {
        for ( uint i = 0; i < g_wfMapVoteCandidates.length(); i++ )
        {
            if ( g_wfMapVoteCandidates[i] == target )
            {
                chosenIdx = int( i );
                break;
            }
        }
    }

    if ( chosenIdx < 0 )
    {
        G_PrintMsg( ent, "^3[MAP VOTE]^7 Invalid map '" + rawTarget + "'.\n" );
        return;
    }

    g_wfMapVoteChoices[uint( slot )] = chosenIdx;
    WF_Ranked_PrintChunked( null, "^5[MAP VOTE]^7 " + client.name + "^7 voted for ^3" + g_wfMapVoteCandidates[uint( chosenIdx )] + "^7\n" );
    WF_Veto_PublishConfigString();
}

String WF_Veto_GetMapVoteWinner()
{
    if ( !g_wfMapVoteActive || g_wfMapVoteCandidates.length() == 0 )
        return "";

    int bestIdx = -1;
    int bestVotes = 0;
    for ( uint m = 0; m < g_wfMapVoteCandidates.length(); m++ )
    {
        int cnt = 0;
        for ( int s = 0; s < maxClients; s++ )
        {
            if ( uint( s ) < g_wfMapVoteChoices.length() && g_wfMapVoteChoices[uint( s )] == int( m ) )
                cnt++;
        }
        if ( cnt > bestVotes )
        {
            bestVotes = cnt;
            bestIdx = int( m );
        }
    }
    if ( bestIdx < 0 || bestVotes <= 0 )
        return "";
    return g_wfMapVoteCandidates[uint( bestIdx )];
}

void WF_Ranked_Veto_OnMatchEnd()
{
    if ( !WF_Veto_IsPostmatchVoteEnabled() || g_wfSeriesActive || g_wfVetoActive || g_wfVetoPendingMapLoad )
        return;

    String[] pool;
    WF_Veto_CollectActivePoolMaps( pool );
    String curMap = WF_Ranked_GetMapName().tolower();
    String[] candidates;
    bool curMapInPool = false;
    bool curMapIncluded = false;
    for ( uint i = 0; i < pool.length(); i++ )
    {
        bool isCur = ( !curMap.empty() && pool[i] == curMap );
        if ( isCur )
            curMapInPool = true;
        if ( int( candidates.length() ) < WF_RANKED_MAPVOTE_MAX_MAPS )
        {
            uint pos = candidates.length();
            candidates.resize( pos + 1 );
            candidates[pos] = pool[i];
            if ( isCur )
                curMapIncluded = true;
        }
    }

    if ( curMapInPool && !curMapIncluded && candidates.length() > 0 )
        candidates[candidates.length() - 1] = curMap;

    if ( candidates.length() < 2 )
        return;

    int humanCount = 0;
    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c != null && c.state() >= CS_SPAWNED && !c.isBot() )
            humanCount++;
    }
    if ( humanCount <= 0 )
        return;

    g_wfMapVoteActive = true;
    g_wfMapVoteCandidates = candidates;
    g_wfMapVoteChoices.resize( maxClients );
    for ( int i = 0; i < maxClients; i++ )
        g_wfMapVoteChoices[uint( i )] = -1;
    g_wfMapVoteStartedMono = WF_Ranked_GetMonoClockMs();
    WF_Veto_ResetUiPushed();
    WF_Veto_PublishConfigString();

    String listText = "";
    for ( uint i = 0; i < g_wfMapVoteCandidates.length(); i++ )
    {
        if ( i > 0 )
            listText += "  ";
        listText += "^3" + ( i + 1 ) + "^7:" + g_wfMapVoteCandidates[i];
    }
    WF_Ranked_PrintChunked( null, "^5[MAP VOTE]^7 Vote for the next map (^3!mapvote <map|#>^7): " + listText + "\n" );

    if ( WF_Veto_IsUiEnabled() )
    {
        for ( int i = 0; i < maxClients; i++ )
        {
            Client @c = @G_GetClient( i );
            if ( @c != null && c.state() >= CS_SPAWNED && !c.isBot() )
                WF_Veto_PushUiToClient( i, @c );
        }
    }
}

bool WF_Ranked_Veto_OnPostmatchFinish()
{
    if ( !g_wfMapVoteActive )
        return false;

    String winner = WF_Veto_GetMapVoteWinner();
    g_wfMapVoteActive = false;
    g_wfMapVoteCandidates.resize( 0 );
    g_wfMapVoteChoices.resize( 0 );
    WF_Veto_CloseUiForAll();

    if ( !winner.empty() && WF_Mappools_IsValidMapSlug( winner ) )
    {
        G_Print( "[warfork-ranked] Post-match map vote winner: " + winner + "\n" );
        G_CmdExecute( "map " + winner + "\n" );
        return true;
    }
    return false;
}

// ---------------------------------------------------------------------------
// Initialization & Lifecycle Hooks
// ---------------------------------------------------------------------------

void WF_Ranked_Veto_Init()
{
    g_wfCupAssign.reset();
    g_wfCupAssignVersion = "";
    g_wfLastAssignReloadTime = 0;
    g_wfLastVetoThinkTime = 0;
    g_wfLastCompletedCupMatchId = 0;
    g_wfVetoLastConfigString = "";
    g_wfVetoLastCsTickMono = 0;
    WF_Veto_ResetUiPushed();
    WF_Veto_ResetSession();
    WF_Veto_ResetKickCooldowns();
    G_ConfigString( CS_GENERAL, "" );

    G_RegisterCallvote( "veto", "ban_first|pick_first [bo1|bo3|bo5|bo7]", "text", "Start a coin-toss map veto with the active mappool" );
    G_RegisterCommand( "ban" );
    G_RegisterCommand( "pick" );
    G_RegisterCommand( "veto" );
    G_RegisterCommand( "mapvote" );

    WF_Ranked_ReloadCupAssignmentIfChanged( true );
    WF_Veto_PureRegisterUiAssets();
}

void WF_Ranked_Veto_OnSpawnGametype()
{
    g_wfLastAssignReloadTime = 0;
    g_wfLastVetoThinkTime = 0;
    g_wfVetoLastConfigString = "";
    g_wfVetoLastCsTickMono = 0;
    WF_Veto_ResetUiPushed();
    WF_Veto_ResetSession();
    WF_Veto_ResetKickCooldowns();
    G_ConfigString( CS_GENERAL, "" );

    WF_Ranked_ReloadCupAssignmentIfChanged( true );
}

void WF_Ranked_Veto_OnScoreEvent( Client @client, const String &in score_event )
{
    if ( score_event != "disconnect" || @client == null )
        return;

    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    int slot = ent.playerNum;
    if ( slot >= 0 && uint( slot ) < g_wfVetoUiPushed.length() )
        g_wfVetoUiPushed[uint( slot )] = false;
    if ( slot >= 0 && uint( slot ) < g_wfMapVoteChoices.length() )
        g_wfMapVoteChoices[uint( slot )] = -1;
}

// Returns false when a non-participant tried to join TEAM_ALPHA / TEAM_BETA
// during an active veto so GT_PlayerRespawn can abort early.
bool WF_Ranked_Veto_CheckTeamJoin( Entity @ent, int old_team, int new_team )
{
    if ( !g_wfVetoActive || @ent == null || @ent.client == null )
        return true;

    if ( new_team != TEAM_ALPHA && new_team != TEAM_BETA )
        return true;

    if ( !ent.client.isBot() )
    {
        String steamId = WF_Ranked_ExtractSteamId( @ent.client );
        if ( WF_Veto_IsParticipantSteamId( steamId ) )
        {
            int pSlot = ent.playerNum;
            if ( pSlot >= 0 && uint( pSlot ) < g_wfVetoUiPushed.length() )
                g_wfVetoUiPushed[uint( pSlot )] = false;
            return true;
        }
    }

    int slot = ent.playerNum;
    int64 nowMono = WF_Ranked_GetMonoClockMs();
    if ( slot >= 0 && uint( slot ) < g_wfVetoLastKickWarnTime.length() )
    {
        if ( nowMono - g_wfVetoLastKickWarnTime[slot] >= WF_RANKED_VETO_WARN_COOLDOWN_MS )
        {
            g_wfVetoLastKickWarnTime[slot] = nowMono;
            G_CmdExecute( "putteam " + slot + " spec\n" );
            G_PrintMsg( ent, "^3[VETO]^7 A map veto is in progress ("
                + g_wfVetoP1Name + "^7 vs " + g_wfVetoP2Name + "^7). Arena is locked.\n" );
        }
    }

    return false;
}

void WF_Ranked_Veto_EvaluateCupAssignment()
{
    if ( !g_wfCupAssign.active )
        return;

    if ( g_wfVetoActive || g_wfVetoPendingMapLoad )
        return;

    if ( match.getState() > MATCH_STATE_WARMUP )
        return;

    // Mode 1: Pre-vetoed Discord cup match (vetoStatus == "completed" with PICKED maps)
    if ( g_wfCupAssign.vetoStatus == "completed" && g_wfCupAssign.pickedMaps.length() > 0 )
    {
        if ( WF_Series_IsActiveForCupMatch( g_wfCupAssign.cupMatchId ) )
            return;

        Client @c1 = @WF_Veto_FindArenaClientBySteamId( g_wfCupAssign.p1SteamId );
        Client @c2 = @WF_Veto_FindArenaClientBySteamId( g_wfCupAssign.p2SteamId );
        if ( @c1 == null || @c2 == null )
            return;

        WF_Series_StartWithQueue(
            g_wfCupAssign.bestOf,
            g_wfCupAssign.p1Advantage,
            g_wfCupAssign.cupMatchId,
            g_wfCupAssign.p1SteamId,
            c1.name,
            g_wfCupAssign.p2SteamId,
            c2.name,
            g_wfCupAssign.pickedMaps );

        String joinedPicked = "";
        for ( uint i = 0; i < g_wfCupAssign.pickedMaps.length(); i++ )
        {
            if ( i > 0 )
                joinedPicked += " -> ";
            joinedPicked += g_wfCupAssign.pickedMaps[i];
        }
        WF_Ranked_PrintChunked( null,
            "^2[CUP SERIES]^7 Pre-vetoed Bo" + g_wfCupAssign.bestOf + " match locked ("
            + c1.name + "^7 vs " + c2.name + "^7). Maps: ^3" + joinedPicked + "^7\n" );
        return;
    }

    // S9-06: Check persisted last-completed cupMatchId cvar across map loads so
    // a completed cup series never immediately re-locks before cup_assignment.dat refreshes.
    Cvar lastDoneCvar( "wf_ranked_last_completed_cup_match_id", "0", 0 );
    int persistedCompletedId = lastDoneCvar.integer;
    if ( persistedCompletedId > 0 && persistedCompletedId == g_wfCupAssign.cupMatchId )
        return;

    // Mode 2: Cup in-game veto (vetoMode != "none", vetoStatus == "pending", vetoVenue != "discord_only")
    if ( g_wfCupAssign.vetoMode != "none"
        && g_wfCupAssign.vetoStatus == "pending"
        && g_wfCupAssign.vetoVenue != "discord_only"
        && g_wfCupAssign.cupMatchId != g_wfLastCompletedCupMatchId
        && !WF_Series_IsActiveForCupMatch( g_wfCupAssign.cupMatchId ) )
    {
        Client @c1 = @WF_Veto_FindArenaClientBySteamId( g_wfCupAssign.p1SteamId );
        Client @c2 = @WF_Veto_FindArenaClientBySteamId( g_wfCupAssign.p2SteamId );
        if ( @c1 == null || @c2 == null )
            return;

        String[] pool = g_wfCupAssign.poolMaps;
        if ( pool.length() == 0 )
            WF_Veto_CollectActivePoolMaps( pool );

        int maxMaps = WF_Veto_GetMaxMaps( g_wfCupAssign.bestOf, g_wfCupAssign.p1Advantage );
        if ( int( pool.length() ) >= maxMaps )
        {
            WF_Veto_StartSession(
                g_wfCupAssign.cupMatchId,
                g_wfCupAssign.bestOf,
                g_wfCupAssign.p1Advantage,
                g_wfCupAssign.vetoMode,
                g_wfCupAssign.p1SteamId,
                c1.name,
                g_wfCupAssign.p2SteamId,
                c2.name,
                pool );
        }
    }
}

void WF_Ranked_Veto_OnThink()
{
    int64 nowMono = WF_Ranked_GetMonoClockMs();

    // Execute post-veto 5-second countdown to load Map 1.
    if ( g_wfVetoPendingMapLoad && g_wfVetoMapLoadTime >= 0 )
    {
        if ( nowMono >= g_wfVetoMapLoadTime )
        {
            String targetMap = g_wfVetoMapLoadTarget;
            g_wfVetoPendingMapLoad = false;
            g_wfVetoMapLoadTime = -1;
            g_wfVetoMapLoadTarget = "";
            if ( WF_Mappools_IsValidMapSlug( targetMap ) )
            {
                G_Print( "[warfork-ranked] Auto-loading vetoed Map 1: " + targetMap + "\n" );
                G_CmdExecute( "map " + targetMap + "\n" );
            }
            return;
        }
    }

    // RCON bridge: `set wf_ranked_assign_req <cupMatchId>` forces immediate assignment reload.
    Cvar reqCvar( "wf_ranked_assign_req", "", 0 );
    String reqToken = reqCvar.string.getToken( 0 );
    if ( !reqToken.empty() )
    {
        reqCvar.set( "" );
        g_wfLastAssignReloadTime = nowMono;
        WF_Ranked_ReloadCupAssignmentIfChanged( true );
    }
    else if ( nowMono - g_wfLastAssignReloadTime >= WF_RANKED_ASSIGN_RELOAD_MS )
    {
        g_wfLastAssignReloadTime = nowMono;
        WF_Ranked_ReloadCupAssignmentIfChanged( false );
    }

    if ( nowMono - g_wfLastVetoThinkTime < WF_RANKED_VETO_THINK_MS )
        return;
    g_wfLastVetoThinkTime = nowMono;

    if ( g_wfVetoActive )
    {
        gametype.hasChallengersQueue = false;

        // Abort standalone/cup veto if match somehow left warmup.
        if ( match.getState() > MATCH_STATE_WARMUP )
        {
            WF_Veto_ResetSession();
            if ( !g_wfSeriesActive )
                gametype.hasChallengersQueue = true;
            return;
        }

        // Clear UI push flags for disconnected/unspawned slots and re-push to
        // reconnecting veto participants if they rejoined mid-veto.
        for ( int i = 0; i < maxClients; i++ )
        {
            Client @c = @G_GetClient( i );
            if ( @c == null || c.state() < CS_SPAWNED || c.isBot() )
            {
                if ( uint( i ) < g_wfVetoUiPushed.length() )
                    g_wfVetoUiPushed[uint( i )] = false;
            }
        }
        Client @v1 = @WF_Veto_FindArenaClientBySteamId( g_wfVetoP1SteamId );
        Client @v2 = @WF_Veto_FindArenaClientBySteamId( g_wfVetoP2SteamId );
        if ( @v1 != null && @v1.getEnt() != null )
            WF_Veto_PushUiToClient( v1.getEnt().playerNum, @v1 );
        if ( @v2 != null && @v2.getEnt() != null )
            WF_Veto_PushUiToClient( v2.getEnt().playerNum, @v2 );

        // S9-02: Abort veto if either participant disconnects for >60s or turn times out (180s),
        // restoring challengers queue so the server arena cannot stay permanently locked.
        if ( @v1 == null || @v2 == null )
        {
            if ( g_wfVetoMissingSinceTime < 0 )
                g_wfVetoMissingSinceTime = nowMono;
            else if ( nowMono - g_wfVetoMissingSinceTime >= WF_RANKED_VETO_ABSENCE_ABORT_MS )
            {
                WF_Ranked_PrintChunked( null,
                    "^3[VETO]^7 Map veto cancelled because a participant left the server for 60s.\n" );
                WF_Veto_ResetSession();
                if ( !g_wfSeriesActive )
                    gametype.hasChallengersQueue = true;
                return;
            }
        }
        else
        {
            g_wfVetoMissingSinceTime = -1;
        }

        if ( g_wfVetoTurnStartedAt <= 0 )
            g_wfVetoTurnStartedAt = nowMono;
        else if ( nowMono - g_wfVetoTurnStartedAt >= WF_RANKED_VETO_TURN_TIMEOUT_MS )
        {
            WF_Ranked_PrintChunked( null,
                "^3[VETO]^7 Map veto cancelled after 180s inactivity timeout.\n" );
            WF_Veto_ResetSession();
            if ( !g_wfSeriesActive )
                gametype.hasChallengersQueue = true;
            return;
        }

        if ( nowMono - g_wfVetoLastCsTickMono >= WF_RANKED_VETO_CS_TICK_MS )
        {
            g_wfVetoLastCsTickMono = nowMono;
            WF_Veto_PublishConfigString();
        }

        if ( nowMono - g_wfVetoLastReminderTime >= WF_RANKED_VETO_REMINDER_MS )
        {
            g_wfVetoLastReminderTime = nowMono;
            WF_Veto_AnnounceTurn( true );
        }
        return;
    }

    if ( g_wfMapVoteActive )
    {
        if ( match.getState() < MATCH_STATE_POSTMATCH )
        {
            g_wfMapVoteActive = false;
            WF_Veto_CloseUiForAll();
        }
        else if ( nowMono - g_wfVetoLastCsTickMono >= WF_RANKED_VETO_CS_TICK_MS )
        {
            g_wfVetoLastCsTickMono = nowMono;
            WF_Veto_PublishConfigString();
        }
        return;
    }

    g_wfVetoMissingSinceTime = -1;
    g_wfVetoTurnStartedAt = 0;
    WF_Ranked_Veto_EvaluateCupAssignment();
}

// ---------------------------------------------------------------------------
// Console, Chat & Callvote Handlers
// ---------------------------------------------------------------------------

void WF_Ranked_Veto_OnCommand( Client @client, const String &in cmdString, const String &in argsString )
{
    if ( @client == null )
        return;

    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    if ( cmdString == "ban" || cmdString == "pick" )
    {
        WF_Veto_HandleAction( @client, cmdString, argsString.getToken( 0 ) );
        return;
    }

    if ( cmdString == "mapvote" )
    {
        WF_Veto_HandleMapVote( @client, argsString.getToken( 0 ) );
        return;
    }

    // `veto` status command
    if ( !g_wfVetoActive )
    {
        WF_Ranked_PrintChunked( ent,
            "^5[VETO]^7 No active map veto. Use ^3callvote veto <ban_first|pick_first> [bo1|bo3|bo5|bo7]^7 to start one.\n" );
        return;
    }

    String action = WF_Veto_CurrentTurnAction();
    String msg = "^5[VETO Bo" + g_wfVetoBestOf + " (" + g_wfVetoMode + ")]^7 "
        + g_wfVetoP1Name + "^7 vs " + g_wfVetoP2Name + "\n"
        + "  ^2Turn:^7 " + WF_Veto_CurrentTurnActorName() + "^7 to ^3" + action + "^7\n"
        + "  ^5Remaining:^7 " + WF_Veto_FormatRemainingList() + "\n";

    if ( g_wfVetoBannedMaps.length() > 0 )
    {
        msg += "  ^1Banned:^7 ";
        for ( uint i = 0; i < g_wfVetoBannedMaps.length(); i++ )
        {
            if ( i > 0 ) msg += ", ";
            msg += g_wfVetoBannedMaps[i];
        }
        msg += "\n";
    }
    if ( g_wfVetoPickedMaps.length() > 0 )
    {
        msg += "  ^2Picked:^7 ";
        for ( uint i = 0; i < g_wfVetoPickedMaps.length(); i++ )
        {
            if ( i > 0 ) msg += ", ";
            msg += g_wfVetoPickedMaps[i];
        }
        msg += "\n";
    }

    WF_Ranked_PrintChunked( ent, msg );
}

String WF_Veto_UnwrapChatText( const String &in argsString )
{
    uint start = 0;
    uint end = argsString.len();
    while ( start < end && ( argsString[start] == 32 || argsString[start] == 9 ) )
        start++;
    while ( end > start && ( argsString[end - 1] == 32 || argsString[end - 1] == 9 ) )
        end--;
    if ( end >= start + 2 && argsString[start] == 34 && argsString[end - 1] == 34 )
    {
        start++;
        end--;
    }
    if ( start >= end )
        return "";
    return argsString.substr( start, end - start );
}

bool WF_Ranked_Veto_OnChatCommand( Client @client, const String &in cmdString, const String &in argsString )
{
    if ( @client == null )
        return false;

    String text = WF_Veto_UnwrapChatText( argsString );
    if ( text.empty() || text[0] != 33 ) // '!'
        return false;

    String firstTok = text.getToken( 0 ).tolower();
    if ( firstTok == "!ban" )
    {
        WF_Veto_HandleAction( @client, "ban", text.getToken( 1 ) );
        return true;
    }
    if ( firstTok == "!pick" )
    {
        WF_Veto_HandleAction( @client, "pick", text.getToken( 1 ) );
        return true;
    }
    if ( firstTok == "!veto" )
    {
        WF_Ranked_Veto_OnCommand( @client, "veto", "" );
        return true;
    }
    if ( firstTok == "!mapvote" )
    {
        WF_Veto_HandleMapVote( @client, text.getToken( 1 ) );
        return true;
    }

    return false;
}

bool WF_Ranked_Veto_OnVoteValidate( Client @client, const String &in argsString )
{
    Entity @callerEnt = ( @client != null ) ? @client.getEnt() : null;

    if ( g_wfVetoActive || g_wfVetoPendingMapLoad )
    {
        if ( @callerEnt != null )
            G_PrintMsg( callerEnt, "^3[VETO]^7 A map veto is already in progress.\n" );
        return false;
    }

    if ( match.getState() > MATCH_STATE_WARMUP )
    {
        if ( @callerEnt != null )
            G_PrintMsg( callerEnt, "^3[VETO]^7 Map veto can only be started during warmup.\n" );
        return false;
    }

    String mode = argsString.getToken( 1 ).tolower();
    if ( mode != "ban_first" && mode != "pick_first" )
    {
        if ( @callerEnt != null )
            G_PrintMsg( callerEnt, "^3[VETO]^7 Usage: callvote veto <ban_first|pick_first> [bo1|bo3|bo5|bo7]\n" );
        return false;
    }

    String boTok = argsString.getToken( 2 ).tolower();
    int bestOf = 3;
    if ( !boTok.empty() )
    {
        bestOf = WF_Series_ParseModeBestOf( boTok );
        if ( bestOf < 0 )
        {
            if ( @callerEnt != null )
                G_PrintMsg( callerEnt, "^3[VETO]^7 Invalid series length '" + boTok + "'. Use bo1, bo3, bo5, or bo7.\n" );
            return false;
        }
    }

    Team @alpha = @G_GetTeam( TEAM_ALPHA );
    Team @beta = @G_GetTeam( TEAM_BETA );
    Entity @entA = ( @alpha != null ) ? @alpha.ent( 0 ) : null;
    Entity @entB = ( @beta != null ) ? @beta.ent( 0 ) : null;

    if ( @entA == null || @entA.client == null || @entB == null || @entB.client == null
        || entA.client.isBot() || entB.client.isBot() )
    {
        if ( @callerEnt != null )
            G_PrintMsg( callerEnt, "^3[VETO]^7 Two human players must be in the arena to start a map veto.\n" );
        return false;
    }

    String sidA = WF_Ranked_ExtractSteamId( @entA.client );
    String sidB = WF_Ranked_ExtractSteamId( @entB.client );
    if ( sidA.empty() || sidB.empty() || sidA == sidB )
    {
        if ( @callerEnt != null )
            G_PrintMsg( callerEnt, "^3[VETO]^7 Both duelists must have verified distinct SteamIDs for map veto.\n" );
        return false;
    }

    String[] pool;
    WF_Veto_CollectActivePoolMaps( pool );
    if ( int( pool.length() ) < bestOf )
    {
        if ( @callerEnt != null )
            G_PrintMsg( callerEnt, "^3[VETO]^7 Active mappool has only " + pool.length()
                + " map(s); Bo" + bestOf + " veto requires at least " + bestOf + ".\n" );
        return false;
    }

    return true;
}

bool WF_Ranked_Veto_OnVotePassed( Client @client, const String &in argsString )
{
    String mode = argsString.getToken( 1 ).tolower();
    if ( mode != "ban_first" && mode != "pick_first" )
        return false;

    String boTok = argsString.getToken( 2 ).tolower();
    int bestOf = boTok.empty() ? 3 : WF_Series_ParseModeBestOf( boTok );
    if ( bestOf < 0 )
        return false;

    Team @alpha = @G_GetTeam( TEAM_ALPHA );
    Team @beta = @G_GetTeam( TEAM_BETA );
    Entity @entA = ( @alpha != null ) ? @alpha.ent( 0 ) : null;
    Entity @entB = ( @beta != null ) ? @beta.ent( 0 ) : null;

    if ( @entA == null || @entA.client == null || @entB == null || @entB.client == null
        || entA.client.isBot() || entB.client.isBot() )
    {
        WF_Ranked_PrintChunked( null, "^3[VETO]^7 Could not start map veto: two human players must be in the arena.\n" );
        return true;
    }

    String sidA = WF_Ranked_ExtractSteamId( @entA.client );
    String sidB = WF_Ranked_ExtractSteamId( @entB.client );
    if ( sidA.empty() || sidB.empty() || sidA == sidB )
    {
        WF_Ranked_PrintChunked( null, "^3[VETO]^7 Could not start map veto: verified distinct SteamIDs required.\n" );
        return true;
    }

    String[] pool;
    WF_Veto_CollectActivePoolMaps( pool );
    if ( !WF_Veto_StartSession( 0, bestOf, 0, mode, sidA, entA.client.name, sidB, entB.client.name, pool ) )
    {
        WF_Ranked_PrintChunked( null, "^3[VETO]^7 Could not start map veto: active mappool too small for Bo" + bestOf + ".\n" );
    }
    return true;
}
