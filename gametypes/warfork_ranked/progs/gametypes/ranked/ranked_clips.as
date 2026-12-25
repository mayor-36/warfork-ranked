/*
Warfork Ranked — In-Game Console `clip` Bookmarks (AngelScript)
License: MIT

Reads atomic flat files written by `warfork-ranked-sidecar` in `basewf/ranked/`:
  - `ranked/clip_perms.ver`
  - `ranked/clip_perms.dat`
Registers bindable console command `clip` (no chat command, no label):
  - Allowed only during `MATCH_STATE_PLAYTIME` (regulation + overtime) for
    admin-authorized SteamID64s.
  - Active duelists clip their own POV; authorized spectators in first-person
    chasecam clip the chased player's POV.
  - Rapid multi-presses within 3.0s increment the bookmark's `killCount` (1..5),
    followed by a 2.0s post-burst cooldown.
  - Caps: 15 distinct bookmarks per player per match, 60 total per match.
*/

const String WF_RANKED_CLIP_VER_FILE = "ranked/clip_perms.ver";
const String WF_RANKED_CLIP_DAT_FILE = "ranked/clip_perms.dat";

const uint WF_RANKED_CLIP_RELOAD_MS = 1500;
const int64 WF_RANKED_CLIP_BURST_MS = 3000;
const int64 WF_RANKED_CLIP_COOLDOWN_MS = 2000;
const int WF_RANKED_CLIP_MAX_KILLS = 5;
const int WF_RANKED_CLIP_MAX_PER_PLAYER = 15;
const int WF_RANKED_CLIP_MAX_PER_MATCH = 60;

class WfRankedClipBookmark
{
    int64 timestampMs;
    int64 displayClockMs;
    String creatorSteamId;
    int creatorClientNum;
    String targetSteamId;
    int targetClientNum;
    int killCount;
    int64 lastPressLevelTime;

    WfRankedClipBookmark()
    {
        this.timestampMs = 0;
        this.displayClockMs = 0;
        this.creatorSteamId = "";
        this.creatorClientNum = 0;
        this.targetSteamId = "";
        this.targetClientNum = 0;
        this.killCount = 1;
        this.lastPressLevelTime = 0;
    }
}

String[] g_wfClipAllowedSteamIds;
String g_wfClipPermsVersion = "";
int64 g_wfLastClipPermsReloadTime = 0;
WfRankedClipBookmark[] g_wfClipBookmarks;

// ---------------------------------------------------------------------------
// Initialization, Reset & Atomic Permission Loading
// ---------------------------------------------------------------------------

void WF_Ranked_Clips_Init()
{
    g_wfClipAllowedSteamIds.resize( 0 );
    g_wfClipPermsVersion = "";
    g_wfLastClipPermsReloadTime = 0;
    g_wfClipBookmarks.resize( 0 );

    G_RegisterCommand( "clip" );

    WF_Ranked_ReloadClipPermsIfChanged( true );
    G_Print( "[warfork-ranked] Clip bookmarks active (allowed=" + g_wfClipAllowedSteamIds.length() + ")\n" );
}

void WF_Ranked_Clips_ResetMatch()
{
    g_wfClipBookmarks.resize( 0 );
}

void WF_Ranked_ReloadClipPermsIfChanged( bool force )
{
    if ( !G_FileExists( WF_RANKED_CLIP_DAT_FILE ) )
        return;

    String diskVer = "";
    if ( G_FileExists( WF_RANKED_CLIP_VER_FILE ) )
    {
        const String @verText = @G_LoadFile( WF_RANKED_CLIP_VER_FILE );
        if ( @verText != null )
            diskVer = verText.getToken( 0 );
    }

    if ( !force && !diskVer.empty() && diskVer == g_wfClipPermsVersion )
        return;

    const String @datText = @G_LoadFile( WF_RANKED_CLIP_DAT_FILE );
    if ( @datText == null )
        return;

    String[] nextAllowed;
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
        else if ( tag == "ALLOW" )
        {
            String tokSid = line.getToken( 1 );
            if ( tokSid.empty() )
                continue;

            if ( WF_Ranked_IsValidSteamId64( tokSid ) )
            {
                uint apos = nextAllowed.length();
                nextAllowed.resize( apos + 1 );
                nextAllowed[apos] = tokSid;
            }
        }
    }

    g_wfClipAllowedSteamIds = nextAllowed;
    if ( !nextVersion.empty() )
        g_wfClipPermsVersion = nextVersion;
}

void WF_Ranked_Clips_OnThink()
{
    int64 nowMono = WF_Ranked_GetMonoClockMs();
    if ( nowMono - g_wfLastClipPermsReloadTime >= int64( WF_RANKED_CLIP_RELOAD_MS ) )
    {
        g_wfLastClipPermsReloadTime = nowMono;
        WF_Ranked_ReloadClipPermsIfChanged( false );
    }
}

// ---------------------------------------------------------------------------
// Helpers & Console `clip` Command
// ---------------------------------------------------------------------------

bool WF_Clips_IsSteamIdAllowed( const String &in steamId )
{
    if ( steamId.empty() )
        return false;

    uint count = g_wfClipAllowedSteamIds.length();
    for ( uint i = 0; i < count; i++ )
    {
        if ( g_wfClipAllowedSteamIds[i] == steamId )
            return true;
    }
    return false;
}

String WF_Clips_Pad3( int value )
{
    if ( value < 0 )
        value = 0;
    if ( value < 10 )
        return "00" + value;
    if ( value < 100 )
        return "0" + value;
    return "" + value;
}

String WF_Clips_FormatClock( int64 timestampMs )
{
    if ( timestampMs < 0 )
        timestampMs = 0;
    int totalSec = int( timestampMs / 1000 );
    int mins = totalSec / 60;
    int secs = totalSec % 60;
    return WF_Ranked_Pad2( mins ) + ":" + WF_Ranked_Pad2( secs );
}

String WF_Clips_FormatSecondsJson( int64 timestampMs )
{
    if ( timestampMs < 0 )
        timestampMs = 0;
    int64 secs = timestampMs / 1000;
    int ms = int( timestampMs % 1000 );
    return "" + secs + "." + WF_Clips_Pad3( ms );
}

void WF_Ranked_Clips_OnCommand( Client @client )
{
    if ( @client == null )
        return;

    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    if ( !g_wfRankedMatchActive || match.getState() != MATCH_STATE_PLAYTIME )
    {
        G_PrintMsg( ent, "^3[clip]^7 Clip bookmarks can only be saved during live match play.\n" );
        return;
    }

    String callerSteamId = WF_Ranked_ExtractSteamId( @client );
    if ( callerSteamId.empty() || !WF_Clips_IsSteamIdAllowed( callerSteamId ) )
    {
        G_PrintMsg( ent, "^3[clip]^7 You are not authorized to use in-game clip bookmarks.\n" );
        return;
    }

    String targetSteamId = "";
    int targetClientNum = -1;

    if ( ent.team == TEAM_ALPHA || ent.team == TEAM_BETA )
    {
        targetSteamId = callerSteamId;
        targetClientNum = ent.playerNum;
    }
    else if ( client.chaseActive && client.chaseTarget > 0 )
    {
        Entity @targetEnt = @G_GetEntity( client.chaseTarget );
        if ( @targetEnt == null || @targetEnt.client == null
            || ( targetEnt.team != TEAM_ALPHA && targetEnt.team != TEAM_BETA ) )
        {
            G_PrintMsg( ent, "^3[clip]^7 Spectate a player in first-person chasecam to clip their POV.\n" );
            return;
        }
        if ( targetEnt.client.isBot() )
        {
            G_PrintMsg( ent, "^3[clip]^7 Cannot create clip bookmarks for bot players.\n" );
            return;
        }
        targetSteamId = WF_Ranked_ExtractSteamId( @targetEnt.client );
        if ( targetSteamId.empty() )
        {
            G_PrintMsg( ent, "^3[clip]^7 Chased player does not have a verified SteamID.\n" );
            return;
        }
        targetClientNum = targetEnt.playerNum;
    }
    else
    {
        G_PrintMsg( ent, "^3[clip]^7 Spectate a player in first-person chasecam to clip their POV.\n" );
        return;
    }

    int64 nowMono = WF_Ranked_GetMonoClockMs();
    int callerCount = 0;
    int lastCallerIdx = -1;
    uint totalBookmarks = g_wfClipBookmarks.length();

    for ( uint i = 0; i < totalBookmarks; i++ )
    {
        if ( g_wfClipBookmarks[i].creatorSteamId == callerSteamId )
        {
            callerCount++;
            lastCallerIdx = int( i );
        }
    }

    if ( lastCallerIdx >= 0 )
    {
        WfRankedClipBookmark @lastBm = @g_wfClipBookmarks[uint( lastCallerIdx )];
        int64 deltaMs = nowMono - lastBm.lastPressLevelTime;
        bool samePov = ( lastBm.targetSteamId == targetSteamId && lastBm.targetClientNum == targetClientNum );

        if ( samePov && deltaMs >= 0 && deltaMs <= WF_RANKED_CLIP_BURST_MS )
        {
            String clockStr = WF_Clips_FormatClock( lastBm.displayClockMs );
            if ( lastBm.killCount < WF_RANKED_CLIP_MAX_KILLS )
            {
                lastBm.killCount++;
                lastBm.lastPressLevelTime = nowMono;
                G_PrintMsg( ent, "^2[clip]^7 Updated bookmark (" + clockStr + " - last " + lastBm.killCount + " kills).\n" );
            }
            else
            {
                G_PrintMsg( ent, "^3[clip]^7 Bookmark already at maximum (" + clockStr + " - last " + WF_RANKED_CLIP_MAX_KILLS + " kills).\n" );
            }
            return;
        }

        int64 cooldownThreshold = samePov
            ? ( WF_RANKED_CLIP_BURST_MS + WF_RANKED_CLIP_COOLDOWN_MS )
            : WF_RANKED_CLIP_COOLDOWN_MS;
        if ( deltaMs >= 0 && deltaMs < cooldownThreshold )
        {
            G_PrintMsg( ent, "^3[clip]^7 Please wait a moment before creating another clip bookmark.\n" );
            return;
        }
    }

    if ( callerCount >= WF_RANKED_CLIP_MAX_PER_PLAYER )
    {
        G_PrintMsg( ent, "^3[clip]^7 Per-match clip limit reached (" + WF_RANKED_CLIP_MAX_PER_PLAYER + " bookmarks).\n" );
        return;
    }

    if ( int( totalBookmarks ) >= WF_RANKED_CLIP_MAX_PER_MATCH )
    {
        G_PrintMsg( ent, "^3[clip]^7 Match clip bookmark limit reached (" + WF_RANKED_CLIP_MAX_PER_MATCH + " total).\n" );
        return;
    }

    int64 demoElapsedMs = WF_Ranked_GetDemoElapsedMs();
    if ( demoElapsedMs < 0 )
        demoElapsedMs = 0;
    int64 playElapsedMs = WF_Ranked_GetElapsedPlayMs();
    if ( playElapsedMs < 0 )
        playElapsedMs = 0;

    WfRankedClipBookmark bm;
    bm.timestampMs = demoElapsedMs;
    bm.displayClockMs = playElapsedMs;
    bm.creatorSteamId = callerSteamId;
    bm.creatorClientNum = WF_Ranked_MaxInt( 0, ent.playerNum );
    bm.targetSteamId = targetSteamId;
    bm.targetClientNum = WF_Ranked_MaxInt( 0, targetClientNum );
    bm.killCount = 1;
    bm.lastPressLevelTime = nowMono;

    g_wfClipBookmarks.resize( totalBookmarks + 1 );
    g_wfClipBookmarks[totalBookmarks] = bm;

    String clockStr = WF_Clips_FormatClock( bm.displayClockMs );
    G_PrintMsg( ent, "^2[clip]^7 Bookmark saved (" + clockStr + " - last 1 kill; press again within 3s for more).\n" );
}

// ---------------------------------------------------------------------------
// Match Log JSON Serialization
// ---------------------------------------------------------------------------

String WF_Ranked_Clips_SerializeJson()
{
    uint count = g_wfClipBookmarks.length();
    if ( count == 0 )
        return "[]";

    String jsonOut = "[";
    for ( uint i = 0; i < count; i++ )
    {
        if ( i > 0 )
            jsonOut += ",";

        WfRankedClipBookmark @bm = @g_wfClipBookmarks[i];
        jsonOut += "{";
        jsonOut += "\"timestampSeconds\":" + WF_Clips_FormatSecondsJson( bm.timestampMs );
        jsonOut += ",\"steamId\":" + WF_Ranked_JsonNullableString( bm.creatorSteamId );
        jsonOut += ",\"clientNum\":" + bm.creatorClientNum;
        jsonOut += ",\"targetSteamId\":" + WF_Ranked_JsonNullableString( bm.targetSteamId );
        jsonOut += ",\"targetClientNum\":" + bm.targetClientNum;
        jsonOut += ",\"killCount\":" + bm.killCount;
        jsonOut += "}";
    }
    jsonOut += "]";
    return jsonOut;
}
