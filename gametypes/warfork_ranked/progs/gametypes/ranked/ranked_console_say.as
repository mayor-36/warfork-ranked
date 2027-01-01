/*
Warfork Ranked — RCON `say` Cvar Bridge (AngelScript)
License: MIT

Self-contained module shared by `duel_ranked.gt` and `dm_ranked.gt` (zero
dependency on `ranked_logger.as`). Polls `wf_ranked_say` in `OnThink()` to
bypass Qfusion's RCON `say` word-quoting bug:
  - Ignores stale values on the first frame after map load.
  - Clears `wf_ranked_say`, strips control chars/quotes, trims whitespace, and
    truncates safely at UTF-8 boundaries (`<= 180` bytes).
  - Broadcasts `ch 0 "<msg>"` to spawned human clients and logs `^2console: <msg>`.
*/

const uint WF_CONSOLESAY_MAX_BYTES = 180;

bool g_wfConsoleSayFirstFrame = true;

String WF_ConsoleSay_TruncateUtf8( const String &in input, uint maxBytes )
{
    uint length = input.len();
    if ( length <= maxBytes )
        return input;

    uint i = 0;
    uint safeEnd = 0;
    while ( i < length && i < maxBytes )
    {
        uint8 b0 = input[i];
        uint seqLen = 1;
        if ( ( b0 & 0x80 ) == 0x00 )
            seqLen = 1;
        else if ( ( b0 & 0xE0 ) == 0xC0 )
            seqLen = 2;
        else if ( ( b0 & 0xF0 ) == 0xE0 )
            seqLen = 3;
        else if ( ( b0 & 0xF8 ) == 0xF0 )
            seqLen = 4;
        else
            break;

        if ( i + seqLen > maxBytes || i + seqLen > length )
            break;

        bool validSeq = true;
        for ( uint k = 1; k < seqLen; k++ )
        {
            if ( ( input[i + k] & 0xC0 ) != 0x80 )
            {
                validSeq = false;
                break;
            }
        }
        if ( !validSeq )
            break;

        i += seqLen;
        safeEnd = i;
    }

    return input.substr( 0, safeEnd );
}

String WF_ConsoleSay_Sanitize( const String &in raw )
{
    String outStr = "";
    uint length = raw.len();

    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = raw[i];
        if ( ch < 32 || ch == 127 )
            continue;
        if ( ch == 34 || ch == 96 ) // '"' or '`' -> '\''
            outStr += "'";
        else if ( ch == 92 ) // '\\' -> '/'
            outStr += "/";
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

    return WF_ConsoleSay_TruncateUtf8( outStr.substr( start, end - start ), WF_CONSOLESAY_MAX_BYTES );
}

void WF_Ranked_ConsoleSay_Init()
{
    g_wfConsoleSayFirstFrame = true;
}

void WF_Ranked_ConsoleSay_OnSpawnGametype()
{
    g_wfConsoleSayFirstFrame = true;
}

void WF_Ranked_ConsoleSay_OnThink()
{
    Cvar sayCvar( "wf_ranked_say", "", 0 );
    String raw = sayCvar.string;

    if ( g_wfConsoleSayFirstFrame )
    {
        g_wfConsoleSayFirstFrame = false;
        if ( !raw.empty() )
            sayCvar.set( "" );
        return;
    }

    if ( raw.empty() )
        return;

    sayCvar.set( "" );

    String clean = WF_ConsoleSay_Sanitize( raw );
    if ( clean.empty() )
        return;

    String wireCmd = "ch 0 \"" + clean + "\"";
    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c == null || c.state() < CS_SPAWNED || c.isBot() )
            continue;
        c.execGameCommand( wireCmd );
    }

    G_Print( "^2console: " + clean + "\n" );
}
