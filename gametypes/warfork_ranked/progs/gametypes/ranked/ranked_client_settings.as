/*
Warfork Ranked — Client Settings Fingerprinting via `cvarcheck` (AngelScript)
License: MIT

Once per connection (3s post-enterGame delay, tracked across map loads via
plain cvar `wf_ranked_cs_done` and cleared on disconnect), sequentially issues
`cvarcheck <slot> "<cvar>"` (1 cvar at a time, 4s timeout) across key client
settings and `discord_id`. Captures `cvarinfo` replies in `GT_Command` while
still letting `GENERIC_CheatVarResponse` run, and writes race-free JSON files
to `ranked/client_settings/*.json`.
*/

const String WF_RANKED_CS_DIR = "ranked/client_settings/";
const int64 WF_RANKED_CS_SPAWN_DELAY_MS = 3000;
const int64 WF_RANKED_CS_REPLY_TIMEOUT_MS = 4000;
const int64 WF_RANKED_CS_THINK_MS = 100;

class WfCsSlotState
{
    int64 spawnSeenMonoMs;
    bool active;
    int cvarIndex;
    bool awaitingReply;
    int64 sentAtMonoMs;
    String steamId;
    String[] values;

    void reset( uint cvarCount )
    {
        this.spawnSeenMonoMs = -1;
        this.active = false;
        this.cvarIndex = 0;
        this.awaitingReply = false;
        this.sentAtMonoMs = 0;
        this.steamId = "";
        this.values.resize( cvarCount );
        for ( uint i = 0; i < cvarCount; i++ )
            this.values[i] = "";
    }
}

String[] WF_CS_CVARS;
WfCsSlotState[] g_wfCsSlots;
int64 g_wfCsLastThinkMono = 0;

void WF_CS_InitCvarList()
{
    WF_CS_CVARS.resize( 26 );
    // Mouse / accel
    WF_CS_CVARS[0] = "sensitivity";
    WF_CS_CVARS[1] = "m_accel";
    WF_CS_CVARS[2] = "m_accelStyle";
    WF_CS_CVARS[3] = "m_accelOffset";
    WF_CS_CVARS[4] = "m_yaw";
    WF_CS_CVARS[5] = "m_pitch";
    WF_CS_CVARS[6] = "m_filter";
    // FOV / view
    WF_CS_CVARS[7] = "fov";
    WF_CS_CVARS[8] = "zoomfov";
    WF_CS_CVARS[9] = "cg_gun";
    // Video / renderer
    WF_CS_CVARS[10] = "r_mode";
    WF_CS_CVARS[11] = "vid_width";
    WF_CS_CVARS[12] = "vid_height";
    WF_CS_CVARS[13] = "r_picmip";
    WF_CS_CVARS[14] = "r_gamma";
    WF_CS_CVARS[15] = "r_fullbright";
    // Crosshair / HUD
    WF_CS_CVARS[16] = "cg_crosshair";
    WF_CS_CVARS[17] = "cg_crosshair_size";
    WF_CS_CVARS[18] = "cg_crosshair_color";
    WF_CS_CVARS[19] = "cg_clientHUD";
    WF_CS_CVARS[20] = "cg_showFPS";
    WF_CS_CVARS[21] = "cg_showSpeed";
    // Audio
    WF_CS_CVARS[22] = "s_volume";
    WF_CS_CVARS[23] = "s_musicvolume";
    WF_CS_CVARS[24] = "cg_hitsound";
    // Identity / custom
    WF_CS_CVARS[25] = "discord_id";
}

void WF_CS_ResetAllSlots()
{
    uint cvarCount = WF_CS_CVARS.length();
    g_wfCsSlots.resize( maxClients );
    for ( int i = 0; i < maxClients; i++ )
        g_wfCsSlots[uint( i )].reset( cvarCount );
}

String WF_CS_StripColors( const String &in raw )
{
    String outStr = "";
    uint length = raw.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = raw[i];
        if ( ch == 94 && i + 1 < length ) // '^'
        {
            uint8 nextCh = raw[i + 1];
            if ( nextCh >= 48 && nextCh <= 57 )
            {
                i += 1;
                continue;
            }
            if ( nextCh == 94 )
            {
                outStr += "^";
                i += 1;
                continue;
            }
        }
        outStr += raw.substr( i, 1 );
    }
    return outStr;
}

String WF_CS_TrimAndCleanValue( const String &in raw )
{
    String outStr = "";
    uint length = raw.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = raw[i];
        if ( ch < 32 || ch == 127 )
            continue;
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

    String trimmed = outStr.substr( start, end - start );
    if ( trimmed == "(null)" || trimmed == "not found" )
        return "";

    return WF_Ranked_TruncateUtf8( trimmed, 128 );
}

// Extracts the cvar value from `argsString` after the first token (`cvarName`),
// preserving multi-word values and unwrapping optional surrounding quotes.
String WF_CS_ExtractReplyValue( const String &in argsString )
{
    uint length = argsString.len();
    uint pos = 0;

    // Skip leading whitespace
    while ( pos < length && ( argsString[pos] == 32 || argsString[pos] == 9 ) )
        pos++;

    // Skip token 0 (quoted or unquoted cvar name)
    if ( pos < length && argsString[pos] == 34 )
    {
        pos++;
        while ( pos < length && argsString[pos] != 34 )
            pos++;
        if ( pos < length && argsString[pos] == 34 )
            pos++;
    }
    else
    {
        while ( pos < length && argsString[pos] != 32 && argsString[pos] != 9 )
            pos++;
    }

    // Skip whitespace between token 0 and value
    while ( pos < length && ( argsString[pos] == 32 || argsString[pos] == 9 ) )
        pos++;

    uint end = length;
    while ( end > pos && ( argsString[end - 1] == 32 || argsString[end - 1] == 9 ) )
        end--;

    if ( end >= pos + 2 && argsString[pos] == 34 && argsString[end - 1] == 34 )
    {
        pos++;
        end--;
    }

    if ( pos >= end )
        return "";

    return WF_CS_TrimAndCleanValue( argsString.substr( pos, end - pos ) );
}

bool WF_CS_HasDoneToken( int slot, const String &in steamId, bool &out hasOtherForSlot )
{
    hasOtherForSlot = false;
    Cvar doneCvar( "wf_ranked_cs_done", "", 0 );
    String raw = doneCvar.string;
    if ( raw.empty() )
        return false;

    String prefix = "" + slot + ":";
    String exact = prefix + steamId;
    bool foundExact = false;
    uint idx = 0;
    while ( true )
    {
        String tok = raw.getToken( idx );
        if ( tok.empty() )
            break;
        idx++;
        if ( tok == exact )
            foundExact = true;
        else if ( tok.substr( 0, prefix.len() ) == prefix )
            hasOtherForSlot = true;
    }
    return foundExact;
}

void WF_CS_MarkDoneToken( int slot, const String &in steamId )
{
    Cvar doneCvar( "wf_ranked_cs_done", "", 0 );
    String prefix = "" + slot + ":";
    String exact = prefix + steamId;
    String raw = doneCvar.string;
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
    rebuilt += exact;
    doneCvar.set( rebuilt );
}

void WF_CS_ClearDoneSlot( int slot )
{
    Cvar doneCvar( "wf_ranked_cs_done", "", 0 );
    String raw = doneCvar.string;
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
        doneCvar.set( rebuilt );
}

void WF_CS_WriteSnapshot( int slotIdx, Client @client, WfCsSlotState @st )
{
    if ( @client == null || @st == null || st.steamId.empty() )
        return;

    String rawName = WF_Ranked_TruncateUtf8( client.name, 128 );
    if ( rawName.empty() )
        rawName = "Player";

    String cleanName = WF_CS_TrimAndCleanValue( WF_CS_StripColors( rawName ) );
    if ( cleanName.empty() )
        cleanName = "Player";
    cleanName = WF_Ranked_TruncateUtf8( cleanName, 128 );
    if ( cleanName.empty() )
        cleanName = "Player";

    String cvarsJson = "{";
    bool first = true;
    uint cvarCount = WF_CS_CVARS.length();
    for ( uint i = 0; i < cvarCount; i++ )
    {
        String val = st.values[i];
        if ( val.empty() )
            continue;
        if ( !first )
            cvarsJson += ",";
        first = false;
        cvarsJson += WF_Ranked_JsonString( WF_CS_CVARS[i] ) + ":" + WF_Ranked_JsonString( val );
    }
    cvarsJson += "}";

    int64 nowUnix = localTime;
    String json = "{";
    json += "\"steamId\":" + WF_Ranked_JsonString( st.steamId );
    json += ",\"playerNameRaw\":" + WF_Ranked_JsonString( rawName );
    json += ",\"playerNameClean\":" + WF_Ranked_JsonString( cleanName );
    json += ",\"cvars\":" + cvarsJson;
    json += ",\"collectedAt\":" + WF_Ranked_JsonString( WF_Ranked_FormatIsoUtc( nowUnix ) );
    json += "}\n";

    String filePath = WF_RANKED_CS_DIR + nowUnix + "_" + slotIdx + "_" + WF_Ranked_RandomHex6() + ".json";
    G_WriteFile( filePath, json );
}

// ---------------------------------------------------------------------------
// Lifecycle & Command Hooks
// ---------------------------------------------------------------------------

void WF_Ranked_ClientSettings_Init()
{
    WF_CS_InitCvarList();
    WF_CS_ResetAllSlots();
    g_wfCsLastThinkMono = 0;
}

void WF_Ranked_ClientSettings_OnSpawnGametype()
{
    if ( WF_CS_CVARS.length() == 0 )
        WF_CS_InitCvarList();
    WF_CS_ResetAllSlots();
    g_wfCsLastThinkMono = 0;
}

void WF_Ranked_ClientSettings_OnScoreEvent( Client @client, const String &in score_event )
{
    if ( score_event != "disconnect" || @client == null )
        return;

    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    int slot = ent.playerNum;
    if ( slot >= 0 && slot < maxClients )
    {
        WF_CS_ClearDoneSlot( slot );
        if ( uint( slot ) < g_wfCsSlots.length() )
            g_wfCsSlots[uint( slot )].reset( WF_CS_CVARS.length() );
    }
}

void WF_Ranked_ClientSettings_OnCvarInfo( Client @client, const String &in argsString )
{
    if ( @client == null || client.isBot() )
        return;

    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    int slotIdx = ent.playerNum;
    if ( slotIdx < 0 || uint( slotIdx ) >= g_wfCsSlots.length() )
        return;

    WfCsSlotState @st = @g_wfCsSlots[uint( slotIdx )];
    if ( !st.active || !st.awaitingReply )
        return;
    if ( st.cvarIndex < 0 || uint( st.cvarIndex ) >= WF_CS_CVARS.length() )
        return;

    String replyCvar = argsString.getToken( 0 ).tolower();
    String expectedCvar = WF_CS_CVARS[uint( st.cvarIndex )].tolower();
    if ( replyCvar.empty() || replyCvar != expectedCvar )
        return;

    st.values[uint( st.cvarIndex )] = WF_CS_ExtractReplyValue( argsString );
    st.awaitingReply = false;
    st.cvarIndex++;
}

void WF_Ranked_ClientSettings_OnThink()
{
    int64 nowMono = WF_Ranked_GetMonoClockMs();
    if ( nowMono - g_wfCsLastThinkMono < WF_RANKED_CS_THINK_MS )
        return;
    g_wfCsLastThinkMono = nowMono;

    uint cvarCount = WF_CS_CVARS.length();
    if ( int( g_wfCsSlots.length() ) < maxClients )
        WF_CS_ResetAllSlots();

    for ( int i = 0; i < maxClients; i++ )
    {
        WfCsSlotState @st = @g_wfCsSlots[uint( i )];
        Client @c = @G_GetClient( i );

        if ( @c == null || c.state() < CS_CONNECTED || c.isBot() )
        {
            if ( st.active || st.spawnSeenMonoMs >= 0 )
                st.reset( cvarCount );
            WF_CS_ClearDoneSlot( i );
            continue;
        }

        String sid = WF_Ranked_ExtractSteamId( @c );
        if ( sid.empty() )
        {
            if ( st.active || st.spawnSeenMonoMs >= 0 )
                st.reset( cvarCount );
            continue;
        }

        bool hasOtherForSlot = false;
        if ( WF_CS_HasDoneToken( i, sid, hasOtherForSlot ) )
        {
            if ( st.active )
                st.reset( cvarCount );
            continue;
        }
        if ( hasOtherForSlot )
        {
            WF_CS_ClearDoneSlot( i );
            st.reset( cvarCount );
        }

        if ( c.state() < CS_SPAWNED )
        {
            st.spawnSeenMonoMs = -1;
            continue;
        }

        if ( st.spawnSeenMonoMs < 0 )
        {
            st.spawnSeenMonoMs = nowMono;
            continue;
        }

        if ( !st.active )
        {
            if ( nowMono - st.spawnSeenMonoMs < WF_RANKED_CS_SPAWN_DELAY_MS )
                continue;

            st.reset( cvarCount );
            st.spawnSeenMonoMs = nowMono - WF_RANKED_CS_SPAWN_DELAY_MS;
            st.active = true;
            st.steamId = sid;
        }

        if ( st.steamId != sid )
        {
            st.reset( cvarCount );
            continue;
        }

        if ( st.awaitingReply )
        {
            if ( nowMono - st.sentAtMonoMs >= WF_RANKED_CS_REPLY_TIMEOUT_MS )
            {
                st.values[uint( st.cvarIndex )] = "";
                st.awaitingReply = false;
                st.cvarIndex++;
            }
            else
            {
                continue;
            }
        }

        if ( st.cvarIndex >= int( cvarCount ) )
        {
            WF_CS_WriteSnapshot( i, @c, @st );
            WF_CS_MarkDoneToken( i, sid );
            st.reset( cvarCount );
            continue;
        }

        st.awaitingReply = true;
        st.sentAtMonoMs = nowMono;
        G_CmdExecute( "cvarcheck " + i + " \"" + WF_CS_CVARS[uint( st.cvarIndex )] + "\"\n" );
    }
}
