/*
Warfork Ranked — Connect Welcome & Rotating Warmup Tips (AngelScript)
License: MIT

1. Connect Welcome:
   Prints a concise one-line welcome pointing to `warforkranked.com` and key
   commands ~1.5s after a human client spawns. Tracked across map loads via
   plain cvar `wf_ranked_tips_welcomed` (`<slot>:<steamId_or_nameToken>`) and
   cleared on disconnect.
2. Rotating Warmup Tips:
   Shows one rotating warmup tip per match (~6s into MATCH_STATE_WARMUP),
   persisting the rotation index in plain cvar `wf_ranked_tip_idx` across map
   loads. Reads optional sidecar-synced `ranked/tips.dat` (+ `ranked/tips.ver`)
   with built-in Duel Ranked defaults, and never advances when 0 humans are
   connected.
*/

const String WF_RANKED_TIPS_VER_FILE = "ranked/tips.ver";
const String WF_RANKED_TIPS_DAT_FILE = "ranked/tips.dat";

const uint WF_RANKED_TIPS_MAX_COUNT = 32;
const uint WF_RANKED_TIPS_MAX_BYTES = 220;
const int64 WF_RANKED_TIPS_WELCOME_DELAY_MS = 1500;
const int64 WF_RANKED_TIPS_WARMUP_DELAY_MS = 6000;
const int64 WF_RANKED_TIPS_THINK_MS = 500;

String[] g_wfTipsList;
String g_wfTipsVersion = "";
bool g_wfTipsLoadedOnce = false;
bool g_wfTipsShownThisMatch = false;
int64 g_wfTipsWarmupStartMono = 0;
int64 g_wfTipsLastThinkMono = 0;
int64[] g_wfTipsSpawnSeenMono;

void WF_Tips_LoadDefaults( String[] &out tipsOut )
{
    tipsOut.resize( 6 );
    tipsOut[0] = "Type ^3ratings^7 or ^3rank^7 in console to inspect Region and Map ratings for everyone on the server.";
    tipsOut[1] = "Want a Bo3 or Bo5? Use ^3callvote series bo3^7 (or ^3bo5^7/^3bo7^7) during warmup, and check ^3series^7 anytime.";
    tipsOut[2] = "Pick and ban maps interactively with ^3callvote veto ban_first bo3^7 (or ^3pick_first^7).";
    tipsOut[3] = "Switch map rotations with ^3callvote mappool <slug>^7 and view available pools via ^3mappools^7.";
    tipsOut[4] = "Authorized players & casters can bind ^3clip^7 during live play to bookmark highlights for rendering.";
    tipsOut[5] = "View match stats, demos, leaderboards, and cups anytime at ^3warforkranked.com^7.";
}

String WF_Tips_SanitizeLine( const String &in raw )
{
    String outStr = "";
    uint length = raw.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = raw[i];
        if ( ch < 32 || ch == 127 )
            continue;
        if ( ch == 34 ) // '"' -> '\''
            outStr += "'";
        else
            outStr += raw.substr( i, 1 );
    }

    uint start = 0;
    uint end = outStr.len();
    while ( start < end && ( outStr[start] == 32 || outStr[start] == 9 ) )
        start++;
    while ( end > start && ( outStr[end - 1] == 32 || outStr[end - 1] == 9 ) )
        end--;

    if ( start >= end )
        return "";

    return WF_Ranked_TruncateUtf8( outStr.substr( start, end - start ), WF_RANKED_TIPS_MAX_BYTES );
}

String WF_Tips_UnwrapOptionalTipPrefix( const String &in line )
{
    String tag = line.getToken( 0 );
    if ( tag != "TIP" )
        return line;

    // Advance past "TIP" and whitespace
    uint pos = 0;
    uint length = line.len();
    while ( pos < length && ( line[pos] == 32 || line[pos] == 9 ) )
        pos++;
    while ( pos < length && line[pos] != 32 && line[pos] != 9 )
        pos++;
    while ( pos < length && ( line[pos] == 32 || line[pos] == 9 ) )
        pos++;

    uint end = length;
    while ( end > pos && ( line[end - 1] == 32 || line[end - 1] == 9 ) )
        end--;

    if ( end >= pos + 2 && line[pos] == 34 && line[end - 1] == 34 )
    {
        pos++;
        end--;
    }

    if ( pos >= end )
        return "";
    return line.substr( pos, end - pos );
}

void WF_Tips_ReloadIfChanged( bool force )
{
    if ( !G_FileExists( WF_RANKED_TIPS_DAT_FILE ) )
    {
        if ( !g_wfTipsLoadedOnce || g_wfTipsList.length() == 0 )
        {
            WF_Tips_LoadDefaults( g_wfTipsList );
            g_wfTipsLoadedOnce = true;
            g_wfTipsVersion = "";
        }
        return;
    }

    String diskVer = "";
    if ( G_FileExists( WF_RANKED_TIPS_VER_FILE ) )
    {
        const String @verText = @G_LoadFile( WF_RANKED_TIPS_VER_FILE );
        if ( @verText != null )
            diskVer = verText.getToken( 0 );
    }

    if ( !force && g_wfTipsLoadedOnce && !diskVer.empty() && diskVer == g_wfTipsVersion )
        return;

    const String @datText = @G_LoadFile( WF_RANKED_TIPS_DAT_FILE );
    if ( @datText == null )
    {
        if ( g_wfTipsList.length() == 0 )
            WF_Tips_LoadDefaults( g_wfTipsList );
        g_wfTipsLoadedOnce = true;
        return;
    }

    String[] nextTips;
    String nextVer = diskVer;
    uint cursor = 0;
    uint nextCursor = 0;
    String line;
    while ( WF_Ranked_NextLine( datText, cursor, nextCursor, line ) )
    {
        cursor = nextCursor;
        if ( line.len() >= 2 && line[0] == 47 && line[1] == 47 ) // "//"
            continue;

        String tok0 = line.getToken( 0 );
        if ( tok0.empty() )
            continue;
        if ( tok0 == "VERSION" )
        {
            String tv = line.getToken( 1 );
            if ( !tv.empty() )
                nextVer = tv;
            continue;
        }

        String rawTip = WF_Tips_UnwrapOptionalTipPrefix( line );
        String cleanTip = WF_Tips_SanitizeLine( rawTip );
        if ( cleanTip.empty() )
            continue;

        uint pos = nextTips.length();
        nextTips.resize( pos + 1 );
        nextTips[pos] = cleanTip;
        if ( nextTips.length() >= WF_RANKED_TIPS_MAX_COUNT )
            break;
    }

    if ( nextTips.length() == 0 )
        WF_Tips_LoadDefaults( nextTips );

    g_wfTipsList = nextTips;
    g_wfTipsVersion = nextVer;
    g_wfTipsLoadedOnce = true;
}

String WF_Tips_SanitizeNameToken( const String &in rawName )
{
    String outStr = "";
    uint length = rawName.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = rawName[i];
        if ( ch <= 32 || ch == 127 || ch == 58 || ch == 34 || ch == 39 ) // control, space, ':', '"', '\''
            continue;
        outStr += rawName.substr( i, 1 );
        if ( outStr.len() >= 32 )
            break;
    }
    if ( outStr.empty() )
        return "anon";
    return outStr;
}

String WF_Tips_GetClientIdentityToken( Client @client )
{
    if ( @client == null )
        return "anon";
    String steamId = WF_Ranked_ExtractSteamId( @client );
    if ( !steamId.empty() )
        return steamId;
    return WF_Tips_SanitizeNameToken( client.name );
}

bool WF_Tips_IsWelcomed( int slot, const String &in idToken )
{
    Cvar welcomedCvar( "wf_ranked_tips_welcomed", "", 0 );
    String target = "" + slot + ":" + idToken;
    String raw = welcomedCvar.string;
    uint idx = 0;
    while ( true )
    {
        String tok = raw.getToken( idx );
        if ( tok.empty() )
            break;
        if ( tok == target )
            return true;
        idx++;
    }
    return false;
}

void WF_Tips_SetWelcomed( int slot, const String &in idToken )
{
    Cvar welcomedCvar( "wf_ranked_tips_welcomed", "", 0 );
    String prefix = "" + slot + ":";
    String target = prefix + idToken;
    String raw = welcomedCvar.string;
    String rebuilt = "";

    uint idx = 0;
    while ( true )
    {
        String tok = raw.getToken( idx );
        if ( tok.empty() )
            break;
        idx++;
        if ( tok.substr( 0, prefix.len() ) == prefix )
            continue;
        if ( !rebuilt.empty() )
            rebuilt += " ";
        rebuilt += tok;
    }

    if ( !rebuilt.empty() )
        rebuilt += " ";
    rebuilt += target;
    welcomedCvar.set( rebuilt );
}

void WF_Tips_ClearWelcomedSlot( int slot )
{
    Cvar welcomedCvar( "wf_ranked_tips_welcomed", "", 0 );
    String raw = welcomedCvar.string;
    if ( raw.empty() )
        return;

    String prefix = "" + slot + ":";
    String rebuilt = "";
    bool changed = false;
    uint idx = 0;
    while ( true )
    {
        String tok = raw.getToken( idx );
        if ( tok.empty() )
            break;
        idx++;
        if ( tok.substr( 0, prefix.len() ) == prefix )
        {
            changed = true;
            continue;
        }
        if ( !rebuilt.empty() )
            rebuilt += " ";
        rebuilt += tok;
    }

    if ( changed )
        welcomedCvar.set( rebuilt );
}

void WF_Tips_ResetSlots()
{
    g_wfTipsSpawnSeenMono.resize( maxClients );
    for ( int i = 0; i < maxClients; i++ )
        g_wfTipsSpawnSeenMono[uint( i )] = -1;
}

void WF_Ranked_Tips_Init()
{
    g_wfTipsLoadedOnce = false;
    g_wfTipsShownThisMatch = false;
    g_wfTipsWarmupStartMono = WF_Ranked_GetMonoClockMs();
    g_wfTipsLastThinkMono = 0;
    WF_Tips_ResetSlots();
    WF_Tips_ReloadIfChanged( true );
}

void WF_Ranked_Tips_OnSpawnGametype()
{
    g_wfTipsShownThisMatch = false;
    g_wfTipsWarmupStartMono = WF_Ranked_GetMonoClockMs();
    g_wfTipsLastThinkMono = 0;
    WF_Tips_ResetSlots();
    WF_Tips_ReloadIfChanged( true );
}

void WF_Ranked_Tips_OnWarmup()
{
    g_wfTipsShownThisMatch = false;
    g_wfTipsWarmupStartMono = WF_Ranked_GetMonoClockMs();
}

void WF_Ranked_Tips_OnScoreEvent( Client @client, const String &in score_event )
{
    if ( score_event != "disconnect" || @client == null )
        return;

    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    int slot = ent.playerNum;
    if ( slot >= 0 && slot < maxClients )
    {
        WF_Tips_ClearWelcomedSlot( slot );
        if ( uint( slot ) < g_wfTipsSpawnSeenMono.length() )
            g_wfTipsSpawnSeenMono[uint( slot )] = -1;
    }
}

void WF_Ranked_Tips_OnThink()
{
    int64 nowMono = WF_Ranked_GetMonoClockMs();
    if ( nowMono - g_wfTipsLastThinkMono < WF_RANKED_TIPS_THINK_MS )
        return;
    g_wfTipsLastThinkMono = nowMono;

    if ( int( g_wfTipsSpawnSeenMono.length() ) < maxClients )
        WF_Tips_ResetSlots();

    int spawnedHumanCount = 0;

    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c == null || c.state() < CS_CONNECTED || c.isBot() )
        {
            g_wfTipsSpawnSeenMono[uint( i )] = -1;
            WF_Tips_ClearWelcomedSlot( i );
            continue;
        }

        if ( c.state() < CS_SPAWNED )
        {
            g_wfTipsSpawnSeenMono[uint( i )] = -1;
            continue;
        }

        spawnedHumanCount++;

        String idToken = WF_Tips_GetClientIdentityToken( @c );
        if ( WF_Tips_IsWelcomed( i, idToken ) )
            continue;

        if ( g_wfTipsSpawnSeenMono[uint( i )] < 0 )
        {
            g_wfTipsSpawnSeenMono[uint( i )] = nowMono;
            continue;
        }

        if ( nowMono - g_wfTipsSpawnSeenMono[uint( i )] >= WF_RANKED_TIPS_WELCOME_DELAY_MS )
        {
            WF_Tips_SetWelcomed( i, idToken );
            Entity @ent = @c.getEnt();
            if ( @ent != null )
            {
                G_PrintMsg( ent,
                    "^5[Warfork Ranked]^7 Welcome! Stats & demos: ^3warforkranked.com^7 | Commands: ^3ratings^7, ^3series^7, ^3mappools^7, ^3callvote veto^7\n" );
            }
        }
    }

    if ( match.getState() == MATCH_STATE_WARMUP
        && !g_wfTipsShownThisMatch
        && nowMono - g_wfTipsWarmupStartMono >= WF_RANKED_TIPS_WARMUP_DELAY_MS )
    {
        if ( spawnedHumanCount <= 0 )
            return;

        WF_Tips_ReloadIfChanged( false );
        int tipCount = int( g_wfTipsList.length() );
        if ( tipCount <= 0 )
            return;

        Cvar tipIdxCvar( "wf_ranked_tip_idx", "0", 0 );
        int idx = tipIdxCvar.integer;
        if ( idx < 0 )
            idx = 0;
        idx = idx % tipCount;

        WF_Ranked_PrintChunked( null, "^5[TIP]^7 " + g_wfTipsList[uint( idx )] + "\n" );
        g_wfTipsShownThisMatch = true;
        tipIdxCvar.set( "" + ( ( idx + 1 ) % tipCount ) );
    }
}
