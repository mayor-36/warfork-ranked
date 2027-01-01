/*
Warfork Ranked — Dynamic Mappool Callvote & RCON Bridge (AngelScript)
License: MIT

Reads atomic flat files written by `warfork-ranked-sidecar` in `basewf/ranked/`:
  - `ranked/mappools.ver`
  - `ranked/mappools.dat`

Registers:
  - `callvote mappool <default|slug>`
  - console command `mappools` (prints active pool and available pools/maps)

Applies the selected pool to `g_maplist` and `g_enforce_map_pool "1"`,
persists active slug across map loads in `ranked/mappool_state.dat`,
polls `wf_ranked_mappool_req` in OnThink() for hardened RCON pool switches,
and auto-resets to `default` once 0 human players have been connected for 60s.
*/

const String WF_RANKED_MAPPOOLS_VER_FILE = "ranked/mappools.ver";
const String WF_RANKED_MAPPOOLS_DAT_FILE = "ranked/mappools.dat";
const String WF_RANKED_MAPPOOL_STATE_FILE = "ranked/mappool_state.dat";
const String WF_RANKED_FS_RESTART_REQ_FILE = "ranked/fs_restart.req";

const uint WF_RANKED_MAPPOOLS_RELOAD_MS = 1500;
const int64 WF_RANKED_FS_RESTART_CHECK_MS = 2000;
const int64 WF_RANKED_MAPPOOL_THINK_MS = 1000;
const int64 WF_RANKED_MAPPOOL_EMPTY_RESET_MS = 60000;

class WfRankedMappool
{
    String slug;
    String displayName;
    String[] maps;
    String joinedMaps;
}

WfRankedMappool[] g_wfMappools;
String g_wfMappoolsVersion = "";
String g_wfActiveMappoolSlug = "default";

int64 g_wfLastMappoolsReloadTime = 0;
int64 g_wfLastFsRestartCheckTime = 0;
int64 g_wfLastMappoolThinkTime = 0;
int64 g_wfMappoolEmptySinceTime = -1;
bool g_wfBootMapChecked = false;

// ---------------------------------------------------------------------------
// Validation & Parsing Helpers
// ---------------------------------------------------------------------------

bool WF_Mappools_IsValidPoolSlug( const String &in slug )
{
    uint length = slug.len();
    if ( length == 0 || length > 48 )
        return false;

    uint8 first = slug[0];
    bool firstOk = ( first >= 97 && first <= 122 ) || ( first >= 48 && first <= 57 );
    if ( !firstOk )
        return false;

    for ( uint i = 1; i < length; i++ )
    {
        uint8 ch = slug[i];
        bool ok = ( ch >= 97 && ch <= 122 )
            || ( ch >= 48 && ch <= 57 )
            || ch == 45 // '-'
            || ch == 95; // '_'
        if ( !ok )
            return false;
    }

    return true;
}

bool WF_Mappools_IsValidMapSlug( const String &in mapSlug )
{
    uint length = mapSlug.len();
    if ( length == 0 || length > 64 )
        return false;

    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = mapSlug[i];
        bool ok = ( ch >= 97 && ch <= 122 )
            || ( ch >= 48 && ch <= 57 )
            || ch == 45 // '-'
            || ch == 95; // '_'
        if ( !ok )
            return false;
    }

    return true;
}

int WF_Mappools_FindIndex( const String &in slug )
{
    String needle = slug.tolower();
    if ( needle.empty() )
        return -1;

    uint count = g_wfMappools.length();
    for ( uint i = 0; i < count; i++ )
    {
        if ( g_wfMappools[i].slug == needle )
            return int( i );
    }
    return -1;
}

String WF_Mappools_FormatAvailableSlugs()
{
    uint count = g_wfMappools.length();
    if ( count == 0 )
        return "(none loaded)";

    String outStr = "";
    for ( uint i = 0; i < count; i++ )
    {
        if ( i > 0 )
            outStr += ", ";
        outStr += g_wfMappools[i].slug;
    }
    return outStr;
}

// ---------------------------------------------------------------------------
// State Persistence & Pool Application
// ---------------------------------------------------------------------------

void WF_Mappools_SaveActiveSlug( const String &in slug )
{
    G_WriteFile( WF_RANKED_MAPPOOL_STATE_FILE, "MAPPOOL " + slug + "\n" );
}

String WF_Mappools_LoadSavedSlug()
{
    if ( !G_FileExists( WF_RANKED_MAPPOOL_STATE_FILE ) )
        return "default";

    const String @text = @G_LoadFile( WF_RANKED_MAPPOOL_STATE_FILE );
    if ( @text == null )
        return "default";

    uint cursor = 0;
    uint nextCursor = 0;
    String line;
    if ( !WF_Ranked_NextLine( text, cursor, nextCursor, line ) )
        return "default";

    if ( line.getToken( 0 ) != "MAPPOOL" )
        return "default";

    String slug = line.getToken( 1 ).tolower();
    if ( !WF_Mappools_IsValidPoolSlug( slug ) )
        return "default";

    return slug;
}

bool WF_Mappools_ApplyPool( const String &in rawSlug, bool announce )
{
    String slug = rawSlug.tolower();
    int idx = WF_Mappools_FindIndex( slug );
    if ( idx < 0 )
        return false;

    WfRankedMappool @pool = @g_wfMappools[uint( idx )];
    if ( pool.joinedMaps.empty() )
        return false;

    Cvar maplistCvar( "g_maplist", "", 0 );
    maplistCvar.set( pool.joinedMaps );

    Cvar mapPoolCvar( "g_map_pool", "", 0 );
    mapPoolCvar.set( pool.joinedMaps );

    Cvar enforceCvar( "g_enforce_map_pool", "0", 0 );
    enforceCvar.set( "1" );

    g_wfActiveMappoolSlug = pool.slug;
    WF_Mappools_SaveActiveSlug( pool.slug );

    if ( announce )
    {
        WF_Ranked_PrintChunked( null,
            "^2[MAPPOOL]^7 Active map pool switched to "
            + pool.displayName + " (" + pool.slug + "): " + pool.joinedMaps + "\n" );
    }
    else
    {
        G_Print( "[warfork-ranked] Applied map pool '" + pool.slug + "' (" + pool.joinedMaps + ")\n" );
    }

    return true;
}

void WF_Ranked_ReloadMappoolsIfChanged( bool force )
{
    if ( !G_FileExists( WF_RANKED_MAPPOOLS_DAT_FILE ) )
        return;

    String diskVer = "";
    if ( G_FileExists( WF_RANKED_MAPPOOLS_VER_FILE ) )
    {
        const String @verText = @G_LoadFile( WF_RANKED_MAPPOOLS_VER_FILE );
        if ( @verText != null )
            diskVer = verText.getToken( 0 );
    }

    if ( !force && !diskVer.empty() && diskVer == g_wfMappoolsVersion )
        return;

    const String @datText = @G_LoadFile( WF_RANKED_MAPPOOLS_DAT_FILE );
    if ( @datText == null )
        return;

    WfRankedMappool[] nextPools;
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
        else if ( tag == "POOL" )
        {
            String tokSlug = line.getToken( 1 ).tolower();
            String tokDisplay = line.getToken( 2 );
            if ( !WF_Mappools_IsValidPoolSlug( tokSlug ) )
                continue;

            bool duplicate = false;
            for ( uint j = 0; j < nextPools.length(); j++ )
            {
                if ( nextPools[j].slug == tokSlug )
                {
                    duplicate = true;
                    break;
                }
            }
            if ( duplicate )
                continue;

            WfRankedMappool pool;
            pool.slug = tokSlug;
            pool.displayName = tokDisplay.empty() ? tokSlug : tokDisplay;
            pool.joinedMaps = "";

            uint tokIdx = 3;
            while ( true )
            {
                String tokMap = line.getToken( tokIdx ).tolower();
                if ( tokMap.empty() )
                    break;
                tokIdx++;

                if ( !WF_Mappools_IsValidMapSlug( tokMap ) )
                    continue;

                uint mpos = pool.maps.length();
                pool.maps.resize( mpos + 1 );
                pool.maps[mpos] = tokMap;
                if ( !pool.joinedMaps.empty() )
                    pool.joinedMaps += " ";
                pool.joinedMaps += tokMap;
            }

            if ( pool.maps.length() == 0 )
                continue;

            uint ppos = nextPools.length();
            nextPools.resize( ppos + 1 );
            nextPools[ppos] = pool;
        }
    }

    g_wfMappools = nextPools;
    if ( !nextVersion.empty() )
        g_wfMappoolsVersion = nextVersion;

    if ( g_wfActiveMappoolSlug != "default" && WF_Mappools_FindIndex( g_wfActiveMappoolSlug ) < 0 )
    {
        G_Print( "[warfork-ranked] Active map pool '" + g_wfActiveMappoolSlug + "' is no longer available; falling back to default.\n" );
        if ( !WF_Mappools_ApplyPool( "default", false ) )
        {
            g_wfActiveMappoolSlug = "default";
            WF_Mappools_SaveActiveSlug( "default" );
        }
    }
}

// ---------------------------------------------------------------------------
// Initialization & Lifecycle Hooks
// ---------------------------------------------------------------------------

void WF_Ranked_Mappools_Init()
{
    g_wfMappools.resize( 0 );
    g_wfMappoolsVersion = "";
    g_wfActiveMappoolSlug = "default";
    g_wfLastMappoolsReloadTime = 0;
    g_wfLastFsRestartCheckTime = 0;
    g_wfLastMappoolThinkTime = 0;
    g_wfMappoolEmptySinceTime = -1;

    G_RegisterCallvote( "mappool", "default or competition slug", "text", "Switch active map pool between default and an active competition or pickup pool" );
    G_RegisterCommand( "mappools" );

    WF_Ranked_ReloadMappoolsIfChanged( true );
    g_wfActiveMappoolSlug = WF_Mappools_LoadSavedSlug();
    G_Print( "[warfork-ranked] Mappools active (pools=" + g_wfMappools.length() + ", current=" + g_wfActiveMappoolSlug + ")\n" );
}

void WF_Ranked_Mappools_OnSpawnGametype()
{
    g_wfLastMappoolsReloadTime = 0;
    g_wfLastFsRestartCheckTime = 0;
    g_wfLastMappoolThinkTime = 0;
    g_wfMappoolEmptySinceTime = -1;
    g_wfBootMapChecked = false;

    WF_Ranked_ReloadMappoolsIfChanged( true );
    String savedSlug = WF_Mappools_LoadSavedSlug();
    if ( !WF_Mappools_ApplyPool( savedSlug, false ) )
    {
        if ( !WF_Mappools_ApplyPool( "default", false ) )
            g_wfActiveMappoolSlug = "default";
    }
}

uint WF_Mappools_HashString( const String &in value )
{
    uint h = 2166136261;
    uint len = value.len();
    for ( uint i = 0; i < len; i++ )
    {
        h ^= uint( value[i] );
        h *= 16777619;
    }
    return h;
}

bool WF_Mappools_MaybePickColdBootMap()
{
    if ( g_wfBootMapChecked )
        return false;
    g_wfBootMapChecked = true;

    Cvar bootPickedCvar( "wf_ranked_boot_map_picked", "", 0 );
    if ( bootPickedCvar.string.getToken( 0 ) == "1" )
        return false;

    Cvar randomStartCvar( "wf_ranked_random_startmap", "1", 0 );
    if ( randomStartCvar.string.getToken( 0 ) == "0" )
    {
        bootPickedCvar.set( "1" );
        return false;
    }

    int humanCount = 0;
    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c != null && c.state() >= CS_CONNECTED && !c.isBot() )
            humanCount++;
    }
    if ( humanCount > 0 )
    {
        bootPickedCvar.set( "1" );
        return false;
    }

    String[] candidates;
    String sourcePoolSlug = g_wfActiveMappoolSlug;
    int poolIdx = WF_Mappools_FindIndex( g_wfActiveMappoolSlug );
    if ( poolIdx < 0 )
    {
        poolIdx = WF_Mappools_FindIndex( "default" );
        sourcePoolSlug = "default";
    }

    if ( poolIdx >= 0 )
    {
        WfRankedMappool @pool = @g_wfMappools[uint( poolIdx )];
        uint mcount = pool.maps.length();
        for ( uint i = 0; i < mcount; i++ )
        {
            if ( WF_Mappools_IsValidMapSlug( pool.maps[i] ) )
            {
                uint pos = candidates.length();
                candidates.resize( pos + 1 );
                candidates[pos] = pool.maps[i];
            }
        }
    }
    else
    {
        sourcePoolSlug = "g_maplist";
        Cvar maplistCvar( "g_maplist", "", 0 );
        String listStr = maplistCvar.string;
        uint tokIdx = 0;
        while ( tokIdx < 64 )
        {
            String tok = listStr.getToken( tokIdx ).tolower();
            if ( tok.empty() )
                break;
            tokIdx++;
            if ( WF_Mappools_IsValidMapSlug( tok ) )
            {
                uint pos = candidates.length();
                candidates.resize( pos + 1 );
                candidates[pos] = tok;
            }
        }
    }

    // Mark picked BEFORE executing `map` so a missing map can never cause a boot loop.
    bootPickedCvar.set( "1" );

    if ( candidates.length() == 0 )
        return false;

    Cvar slugCvar( "wf_ranked_server_slug", "", 0 );
    Cvar portCvar( "net_port", "", 0 );
    uint entropy = uint( rand() );
    entropy ^= uint( WF_Ranked_GetMonoClockMs() & 0x7fffffff );
    entropy ^= WF_Mappools_HashString( slugCvar.string + ":" + portCvar.string );

    uint chosenIdx = entropy % candidates.length();
    String chosen = candidates[chosenIdx];
    String currentMap = WF_Ranked_GetMapName().tolower();

    if ( chosen == currentMap )
    {
        G_Print( "[warfork-ranked] Cold boot random start map kept current map: " + chosen
            + " (pool=" + sourcePoolSlug + ", candidates=" + candidates.length() + ")\n" );
        return false;
    }

    G_Print( "[warfork-ranked] Cold boot random start map selected: " + chosen
        + " (pool=" + sourcePoolSlug + ", candidates=" + candidates.length() + ")\n" );
    G_CmdExecute( "map " + chosen + "\n" );
    return true;
}

void WF_Ranked_Mappools_OnThink()
{
    if ( WF_Mappools_MaybePickColdBootMap() )
        return;

    int64 nowMono = WF_Ranked_GetMonoClockMs();

    // Hot-reload ranked/mappools.dat when ranked/mappools.ver changes.
    if ( nowMono - g_wfLastMappoolsReloadTime >= int64( WF_RANKED_MAPPOOLS_RELOAD_MS ) )
    {
        g_wfLastMappoolsReloadTime = nowMono;
        WF_Ranked_ReloadMappoolsIfChanged( false );
    }

    // Watch ranked/fs_restart.req (written by Hub SFTP deploy) and run fs_restart once server is empty.
    if ( nowMono - g_wfLastFsRestartCheckTime >= WF_RANKED_FS_RESTART_CHECK_MS )
    {
        g_wfLastFsRestartCheckTime = nowMono;
        if ( G_FileExists( WF_RANKED_FS_RESTART_REQ_FILE ) )
        {
            const String @reqText = @G_LoadFile( WF_RANKED_FS_RESTART_REQ_FILE );
            if ( @reqText != null )
            {
                uint reqCursor = 0;
                uint reqNext = 0;
                String reqLine;
                if ( WF_Ranked_NextLine( reqText, reqCursor, reqNext, reqLine )
                    && reqLine.getToken( 0 ) == "FS_RESTART" )
                {
                    String reqNonce = reqLine.getToken( 1 );
                    Cvar lastNonceCvar( "wf_ranked_last_fs_restart_nonce", "", 0 );
                    if ( !reqNonce.empty() && reqNonce != lastNonceCvar.string.getToken( 0 ) )
                    {
                        int fsHumans = 0;
                        for ( int hi = 0; hi < maxClients; hi++ )
                        {
                            Client @hc = @G_GetClient( hi );
                            if ( @hc != null && hc.state() >= CS_CONNECTED && !hc.isBot() )
                                fsHumans++;
                        }
                        if ( fsHumans == 0 )
                        {
                            lastNonceCvar.set( reqNonce );
                            G_WriteFile( WF_RANKED_FS_RESTART_REQ_FILE, "" );
                            String curMap = WF_Ranked_GetMapName();
                            G_Print( "[warfork-ranked] Server empty; running 'maplist rebuild' to mount newly deployed .pk3 maps (nonce=" + reqNonce + ", map=" + curMap + ")\n" );
                            G_CmdExecute( "maplist rebuild\nmap " + curMap + "\n" );
                            return;
                        }
                    }
                }
            }
        }
    }

    // RCON bridge: `set wf_ranked_mappool_req <slug>`
    Cvar reqCvar( "wf_ranked_mappool_req", "", 0 );
    String reqSlug = reqCvar.string.getToken( 0 ).tolower();
    if ( !reqSlug.empty() )
    {
        reqCvar.set( "" );
        if ( WF_Mappools_IsValidPoolSlug( reqSlug ) )
        {
            if ( WF_Mappools_FindIndex( reqSlug ) < 0 )
                WF_Ranked_ReloadMappoolsIfChanged( true );

            if ( !WF_Mappools_ApplyPool( reqSlug, true ) )
            {
                G_Print( "[warfork-ranked] RCON mappool request ignored: unknown pool '" + reqSlug + "'.\n" );
            }
        }
        else
        {
            G_Print( "[warfork-ranked] RCON mappool request ignored: invalid pool slug.\n" );
        }
    }

    // Auto-reset to default after 60s with 0 human players connected.
    if ( nowMono - g_wfLastMappoolThinkTime < WF_RANKED_MAPPOOL_THINK_MS )
        return;
    g_wfLastMappoolThinkTime = nowMono;

    if ( g_wfActiveMappoolSlug == "default" )
    {
        g_wfMappoolEmptySinceTime = -1;
        return;
    }

    int humanCount = 0;
    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c != null && c.state() >= CS_CONNECTED && !c.isBot() )
            humanCount++;
    }

    if ( humanCount == 0 )
    {
        if ( g_wfMappoolEmptySinceTime < 0 )
        {
            g_wfMappoolEmptySinceTime = nowMono;
        }
        else if ( nowMono - g_wfMappoolEmptySinceTime >= WF_RANKED_MAPPOOL_EMPTY_RESET_MS )
        {
            g_wfMappoolEmptySinceTime = -1;
            G_Print( "[warfork-ranked] Server empty for 60s; resetting map pool to default.\n" );
            if ( !WF_Mappools_ApplyPool( "default", false ) )
            {
                g_wfActiveMappoolSlug = "default";
                WF_Mappools_SaveActiveSlug( "default" );
            }
        }
    }
    else
    {
        g_wfMappoolEmptySinceTime = -1;
    }
}

// ---------------------------------------------------------------------------
// Callvote & Console Command Handlers
// ---------------------------------------------------------------------------

bool WF_Ranked_Mappools_OnVoteValidate( Client @client, const String &in argsString )
{
    WF_Ranked_ReloadMappoolsIfChanged( false );

    String reqSlug = argsString.getToken( 1 ).tolower();
    Entity @callerEnt = ( @client != null ) ? @client.getEnt() : null;

    if ( reqSlug.empty() || !WF_Mappools_IsValidPoolSlug( reqSlug ) || WF_Mappools_FindIndex( reqSlug ) < 0 )
    {
        if ( @callerEnt != null )
        {
            WF_Ranked_PrintChunked( callerEnt,
                "^3[MAPPOOL]^7 Invalid or unavailable map pool '" + reqSlug + "'. Available: "
                + WF_Mappools_FormatAvailableSlugs() + "\n" );
        }
        return false;
    }

    return true;
}

bool WF_Ranked_Mappools_OnVotePassed( Client @client, const String &in argsString )
{
    WF_Ranked_ReloadMappoolsIfChanged( false );

    String reqSlug = argsString.getToken( 1 ).tolower();
    if ( !WF_Mappools_ApplyPool( reqSlug, true ) )
    {
        WF_Ranked_PrintChunked( null,
            "^3[MAPPOOL]^7 Could not apply map pool '" + reqSlug + "' (pool not available).\n" );
    }
    return true;
}

void WF_Ranked_Mappools_OnCommand( Client @client )
{
    if ( @client == null )
        return;

    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    WF_Ranked_ReloadMappoolsIfChanged( false );

    String msg = "\n^5[Warfork Ranked]^7 Available Map Pools (Active: ^2" + g_wfActiveMappoolSlug + "^7)\n";
    msg += "^9------------------------------------------------------------^7\n";

    uint count = g_wfMappools.length();
    if ( count == 0 )
    {
        msg += "  ^9No map pools loaded yet.^7\n";
    }
    else
    {
        for ( uint i = 0; i < count; i++ )
        {
            WfRankedMappool @pool = @g_wfMappools[i];
            String activeTag = ( pool.slug == g_wfActiveMappoolSlug ) ? " ^2[ACTIVE]^7" : "";
            msg += "  ^3" + pool.slug + "^7 - " + pool.displayName + activeTag + "\n";
            msg += "    ^9" + pool.joinedMaps + "^7\n";
        }
    }

    msg += "^9------------------------------------------------------------^7\n";
    WF_Ranked_PrintChunked( ent, msg );
}
