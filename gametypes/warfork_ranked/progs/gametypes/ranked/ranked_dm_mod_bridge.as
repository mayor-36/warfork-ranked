/*
Warfork Ranked — DM Moderation Bridge (AngelScript)
License: MIT

Exposes the minimal `WF_Ranked_*` helper functions required by
`ranked/ranked_moderation.as` when loaded under `dm_ranked.gt`, without pulling
in Duel-only `ranked_logger.as` / `ranked_ratings.as` / `ranked_clips.as`.
*/

int64 WF_Ranked_GetMonoClockMs()
{
    return int64( realTime );
}

int64 WF_Ranked_ParseInt64( const String &in s )
{
    return WF_DM_ParseInt64( s );
}

String WF_Ranked_ExtractSteamId( Client @client )
{
    return WF_DM_ExtractSteamId( @client );
}

String WF_Ranked_FormatIsoUtc( int64 unixSeconds )
{
    return WF_DM_FormatIsoUtc( unixSeconds );
}

String WF_Ranked_JsonString( const String &in input )
{
    return WF_DM_JsonString( input );
}

String WF_Ranked_JsonNullableString( const String &in input )
{
    return WF_DM_JsonNullableString( input );
}

String WF_Ranked_RandomHex6()
{
    return WF_DM_RandomHex12().substr( 0, 6 );
}

bool WF_Ranked_NextLine( const String &in text, uint startPos, uint &out nextPos, String &out line )
{
    uint length = text.len();
    if ( startPos >= length )
    {
        nextPos = length;
        line = "";
        return false;
    }

    uint endPos = startPos;
    while ( endPos < length )
    {
        uint8 ch = text[endPos];
        if ( ch == 10 || ch == 13 )
            break;
        endPos++;
    }

    line = text.substr( startPos, endPos - startPos );
    nextPos = endPos;
    while ( nextPos < length && ( text[nextPos] == 10 || text[nextPos] == 13 ) )
        nextPos++;
    return true;
}
