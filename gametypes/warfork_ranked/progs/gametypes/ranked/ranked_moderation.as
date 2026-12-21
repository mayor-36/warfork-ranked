/*
Warfork Ranked — Server-Side Ban & Automated Slur Moderation (AngelScript)
License: MIT

Reads atomic flat files written by `warfork-ranked-sidecar` in `basewf/ranked/`:
  - `ranked/moderation.ver`
  - `ranked/moderation.dat`
Enforces:
  1. Permanent & temporary SteamID64 bans on connect/join and live sync (~15s).
  2. Instant kick on first offense for slurs in player names (join & rename).
  3. Instant kick + full chat suppression for slurs in `say` and `say_team`.
Writes race-free per-event JSON files to `ranked/mod_events/*.json` for the
sidecar to batch-report to `POST /api/internal/moderation/events`.
*/

const String WF_RANKED_MOD_VER_FILE = "ranked/moderation.ver";
const String WF_RANKED_MOD_DAT_FILE = "ranked/moderation.dat";

const uint WF_RANKED_MOD_RELOAD_MS = 1500;
const uint WF_RANKED_MOD_ENFORCE_MS = 500;
const int64 WF_RANKED_MOD_KICK_COOLDOWN_MS = 2000;
const uint WF_RANKED_CHAT_MAX_BYTES = 150;

class WfModBanEntry
{
    String steamId;
    int64 expiresAt; // 0 = permanent, >0 = Unix epoch seconds
}

class WfModSlurRule
{
    int id;
    bool isWordMode;
    String normalizedTerm;
}

WfModBanEntry[] g_wfModBans;
WfModSlurRule[] g_wfModSlurRules;
String[] g_wfModAllowlist;
String g_wfModVersion = "";

int64 g_wfLastModReloadTime = 0;
int64 g_wfLastModEnforceTime = 0;
uint g_wfModEventSeq = 0;

String[] g_wfModLastCheckedName;
int64[] g_wfModLastKickTime;
int64[] g_wfChatWindowStart;
int[] g_wfChatWindowCount;

// ---------------------------------------------------------------------------
// Initialization & Atomic Flat-File Loading
// ---------------------------------------------------------------------------

void WF_Ranked_Moderation_Init()
{
    g_wfModBans.resize( 0 );
    g_wfModSlurRules.resize( 0 );
    g_wfModAllowlist.resize( 0 );
    g_wfModVersion = "";
    g_wfLastModReloadTime = 0;
    g_wfLastModEnforceTime = 0;
    g_wfModEventSeq = 0;

    g_wfModLastCheckedName.resize( maxClients );
    g_wfModLastKickTime.resize( maxClients );
    g_wfChatWindowStart.resize( maxClients );
    g_wfChatWindowCount.resize( maxClients );
    for ( int i = 0; i < maxClients; i++ )
    {
        g_wfModLastCheckedName[i] = "";
        g_wfModLastKickTime[i] = -10000;
        g_wfChatWindowStart[i] = 0;
        g_wfChatWindowCount[i] = 0;
    }

    // Intercept say and say_team prior to broadcast for slur suppression
    G_RegisterCommand( "say" );
    G_RegisterCommand( "say_team" );

    WF_Ranked_ReloadModerationIfChanged( true );
    G_Print( "[warfork-ranked] Moderation active (bans=" + g_wfModBans.length()
        + ", slurRules=" + g_wfModSlurRules.length()
        + ", allowlist=" + g_wfModAllowlist.length() + ")\n" );
}

int64 WF_Mod_ParseInt64( const String &in s )
{
    int64 result = 0;
    uint length = s.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = s[i];
        if ( ch < 48 || ch > 57 )
            break;
        result = result * 10 + int64( ch - 48 );
    }
    return result;
}

void WF_Ranked_ReloadModerationIfChanged( bool force )
{
    if ( !G_FileExists( WF_RANKED_MOD_DAT_FILE ) )
        return;

    String diskVer = "";
    if ( G_FileExists( WF_RANKED_MOD_VER_FILE ) )
    {
        const String @verText = @G_LoadFile( WF_RANKED_MOD_VER_FILE );
        if ( @verText != null )
            diskVer = verText.getToken( 0 );
    }

    if ( !force && !diskVer.empty() && diskVer == g_wfModVersion )
        return;

    const String @datText = @G_LoadFile( WF_RANKED_MOD_DAT_FILE );
    if ( @datText == null )
        return;

    WfModBanEntry[] nextBans;
    WfModSlurRule[] nextRules;
    String[] nextAllow;
    String nextVersion = diskVer;

    int idx = 0;
    while ( true )
    {
        String tag = datText.getToken( idx );
        if ( tag.empty() )
            break;

        if ( tag == "VERSION" )
        {
            String tokVer = datText.getToken( idx + 1 );
            idx += 2;
            if ( !tokVer.empty() )
                nextVersion = tokVer;
        }
        else if ( tag == "BAN" )
        {
            String tokSid = datText.getToken( idx + 1 );
            String tokExp = datText.getToken( idx + 2 );
            idx += 3;
            if ( tokSid.empty() || tokExp.empty() )
                break;

            WfModBanEntry ban;
            ban.steamId = tokSid;
            ban.expiresAt = WF_Mod_ParseInt64( tokExp );
            uint pos = nextBans.length();
            nextBans.resize( pos + 1 );
            nextBans[pos] = ban;
        }
        else if ( tag == "ALLOW" )
        {
            String tokTerm = datText.getToken( idx + 1 );
            idx += 2;
            if ( tokTerm.empty() )
                break;

            uint pos = nextAllow.length();
            nextAllow.resize( pos + 1 );
            nextAllow[pos] = tokTerm.tolower();
        }
        else if ( tag == "SLUR" )
        {
            String tokId = datText.getToken( idx + 1 );
            String tokMode = datText.getToken( idx + 2 );
            String tokTerm = datText.getToken( idx + 3 );
            idx += 4;
            if ( tokId.empty() || tokMode.empty() || tokTerm.empty() )
                break;

            WfModSlurRule rule;
            rule.id = tokId.toInt();
            rule.isWordMode = ( tokMode.tolower() == "word" );
            rule.normalizedTerm = tokTerm.tolower();
            uint pos = nextRules.length();
            nextRules.resize( pos + 1 );
            nextRules[pos] = rule;
        }
        else
        {
            idx += 1;
        }
    }

    g_wfModBans = nextBans;
    g_wfModSlurRules = nextRules;
    g_wfModAllowlist = nextAllow;
    if ( !nextVersion.empty() )
        g_wfModVersion = nextVersion;

    // Re-evaluate all connected names whenever slur rules update
    for ( int i = 0; i < maxClients; i++ )
        g_wfModLastCheckedName[i] = "";
}

// ---------------------------------------------------------------------------
// Warfork Color Stripping, Homoglyph Folding & Run-Length Slur Matcher
// ---------------------------------------------------------------------------

String WF_Mod_StripColors( const String &in raw )
{
    String outStr = "";
    uint length = raw.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = raw[i];
        if ( ch == 94 && i + 1 < length ) // '^'
        {
            uint8 nextCh = raw[i + 1];
            if ( nextCh >= 48 && nextCh <= 57 ) // '0'-'9'
            {
                i += 1;
                continue;
            }
            if ( nextCh == 94 ) // '^^' -> literal '^'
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

String WF_Mod_FoldUtf8AndLower( const String &in stripped )
{
    String outStr = "";
    uint length = stripped.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 b0 = stripped[i];

        // 3-byte UTF-8 zero-width / BOM chars
        if ( b0 == 0xE2 && i + 2 < length )
        {
            uint8 b1 = stripped[i + 1];
            uint8 b2 = stripped[i + 2];
            if ( ( b1 == 0x80 && b2 >= 0x8B && b2 <= 0x8F ) || ( b1 == 0x81 && b2 == 0xA0 ) )
            {
                i += 2;
                continue;
            }
        }
        if ( b0 == 0xEF && i + 2 < length && stripped[i + 1] == 0xBB && stripped[i + 2] == 0xBF )
        {
            i += 2;
            continue;
        }

        // 2-byte UTF-8 soft hyphen & Cyrillic / Greek homoglyphs
        if ( ( b0 == 0xC2 || b0 == 0xC3 || b0 == 0xD0 || b0 == 0xD1 || b0 == 0xCE || b0 == 0xCF ) && i + 1 < length )
        {
            uint8 b1 = stripped[i + 1];
            if ( b0 == 0xC2 && b1 == 0xAD ) { i += 1; continue; } // soft hyphen
            if ( b0 == 0xC3 && b1 == 0x9F ) { outStr += "ss"; i += 1; continue; } // ß
            if ( b0 == 0xD0 )
            {
                if ( b1 == 0x90 || b1 == 0xB0 ) { outStr += "a"; i += 1; continue; } // А, а
                if ( b1 == 0x92 || b1 == 0xB2 ) { outStr += "b"; i += 1; continue; } // В, в
                if ( b1 == 0x95 || b1 == 0xB5 || b1 == 0x81 ) { outStr += "e"; i += 1; continue; } // Е, е, Ё
                if ( b1 == 0x9D || b1 == 0xBD ) { outStr += "h"; i += 1; continue; } // Н, н
                if ( b1 == 0x86 || b1 == 0x87 ) { outStr += "i"; i += 1; continue; } // І, Ї
                if ( b1 == 0x9A || b1 == 0xBA ) { outStr += "k"; i += 1; continue; } // К, к
                if ( b1 == 0x9C || b1 == 0xBC ) { outStr += "m"; i += 1; continue; } // М, м
                if ( b1 == 0x9E || b1 == 0xBE ) { outStr += "o"; i += 1; continue; } // О, о
                if ( b1 == 0xA0 ) { outStr += "p"; i += 1; continue; } // Р
                if ( b1 == 0xA1 ) { outStr += "c"; i += 1; continue; } // С
                if ( b1 == 0xA2 ) { outStr += "t"; i += 1; continue; } // Т
                if ( b1 == 0xA3 ) { outStr += "y"; i += 1; continue; } // У
                if ( b1 == 0xA5 ) { outStr += "x"; i += 1; continue; } // Х
                if ( b1 == 0x85 ) { outStr += "s"; i += 1; continue; } // Ѕ
            }
            else if ( b0 == 0xD1 )
            {
                if ( b1 == 0x80 ) { outStr += "p"; i += 1; continue; } // р
                if ( b1 == 0x81 ) { outStr += "c"; i += 1; continue; } // с
                if ( b1 == 0x82 ) { outStr += "t"; i += 1; continue; } // т
                if ( b1 == 0x83 ) { outStr += "y"; i += 1; continue; } // у
                if ( b1 == 0x85 ) { outStr += "x"; i += 1; continue; } // х
                if ( b1 == 0x91 ) { outStr += "e"; i += 1; continue; } // ё
                if ( b1 == 0x95 ) { outStr += "s"; i += 1; continue; } // ѕ
                if ( b1 == 0x96 || b1 == 0x97 ) { outStr += "i"; i += 1; continue; } // і, ї
            }
            else if ( b0 == 0xCE )
            {
                if ( b1 == 0x91 || b1 == 0xB1 ) { outStr += "a"; i += 1; continue; } // Α, α
                if ( b1 == 0x92 || b1 == 0xB2 ) { outStr += "b"; i += 1; continue; } // Β, β
                if ( b1 == 0x95 || b1 == 0xB5 ) { outStr += "e"; i += 1; continue; } // Ε, ε
                if ( b1 == 0x99 || b1 == 0xB9 ) { outStr += "i"; i += 1; continue; } // Ι, ι
                if ( b1 == 0x9A || b1 == 0xBA ) { outStr += "k"; i += 1; continue; } // Κ, κ
                if ( b1 == 0x9F || b1 == 0xBF ) { outStr += "o"; i += 1; continue; } // Ο, ο
            }
            else if ( b0 == 0xCF )
            {
                if ( b1 == 0x81 ) { outStr += "p"; i += 1; continue; } // ρ
                if ( b1 == 0x84 ) { outStr += "t"; i += 1; continue; } // τ
                if ( b1 == 0x85 ) { outStr += "u"; i += 1; continue; } // υ
                if ( b1 == 0x87 ) { outStr += "x"; i += 1; continue; } // χ
            }
        }

        if ( b0 >= 65 && b0 <= 90 ) // 'A'-'Z'
            outStr += stripped.substr( i, 1 ).tolower();
        else
            outStr += stripped.substr( i, 1 );
    }
    return outStr;
}

bool WF_Mod_IsWordByte( uint8 ch )
{
    return ( ch >= 97 && ch <= 122 )
        || ( ch >= 48 && ch <= 57 )
        || ch == 64 || ch == 36 || ch == 33 || ch == 124 || ch == 43; // @ $ ! | +
}

String WF_Mod_FoldLeet( const String &in base, const String &in mapOne, const String &in mapBang, const String &in mapPipe )
{
    String outStr = "";
    uint length = base.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = base[i];
        if ( ch == 48 ) { outStr += "o"; } // '0'
        else if ( ch == 49 ) { outStr += mapOne; } // '1'
        else if ( ch == 33 ) // '!'
        {
            if ( i + 1 < length && WF_Mod_IsWordByte( base[i + 1] ) )
                outStr += mapBang;
            else
                outStr += " ";
        }
        else if ( ch == 124 ) { outStr += mapPipe; } // '|'
        else if ( ch == 51 ) { outStr += "e"; } // '3'
        else if ( ch == 52 || ch == 64 ) { outStr += "a"; } // '4', '@'
        else if ( ch == 53 || ch == 36 ) { outStr += "s"; } // '5', '$'
        else if ( ch == 55 || ch == 43 ) { outStr += "t"; } // '7', '+'
        else if ( ch == 56 ) { outStr += "b"; } // '8'
        else if ( ch == 57 ) { outStr += "g"; } // '9'
        else if ( ch == 112 && i + 1 < length && base[i + 1] == 104 ) // 'ph' -> 'f'
        {
            outStr += "f";
            i += 1;
        }
        else if ( ch == 118 && i + 1 < length && base[i + 1] == 118 ) // 'vv' -> 'w'
        {
            outStr += "w";
            i += 1;
        }
        else
        {
            outStr += base.substr( i, 1 );
        }
    }
    return outStr;
}

void WF_Mod_TokenizeAlnum( const String &in text, String[] &out tokens )
{
    tokens.resize( 0 );
    String cur = "";
    uint length = text.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = text[i];
        bool isAlnum = ( ch >= 97 && ch <= 122 ) || ( ch >= 48 && ch <= 57 );
        if ( isAlnum )
        {
            cur += text.substr( i, 1 );
        }
        else if ( !cur.empty() )
        {
            uint pos = tokens.length();
            tokens.resize( pos + 1 );
            tokens[pos] = cur;
            cur = "";
        }
    }
    if ( !cur.empty() )
    {
        uint pos = tokens.length();
        tokens.resize( pos + 1 );
        tokens[pos] = cur;
    }
}

bool WF_Mod_IsAllowlisted( const String &in candidate )
{
    uint count = g_wfModAllowlist.length();
    for ( uint i = 0; i < count; i++ )
    {
        if ( g_wfModAllowlist[i] == candidate )
            return true;
    }
    return false;
}

bool WF_Mod_MatchesTokenStretched( const String &in token, const String &in needle )
{
    uint tLen = token.len();
    uint nLen = needle.len();
    if ( nLen == 0 || tLen < nLen )
        return false;

    uint ti = 0;
    uint ni = 0;
    while ( ni < nLen )
    {
        uint8 ch = needle[ni];
        uint nCount = 0;
        while ( ni < nLen && needle[ni] == ch )
        {
            ni++;
            nCount++;
        }

        uint tCount = 0;
        while ( ti < tLen && token[ti] == ch )
        {
            ti++;
            tCount++;
        }

        if ( tCount < nCount )
            return false;
    }
    return ti == tLen;
}

bool WF_Mod_ContainsSubstringStretched( const String &in haystack, const String &in needle )
{
    uint hLen = haystack.len();
    uint nLen = needle.len();
    if ( nLen == 0 || hLen < nLen )
        return false;

    uint8 firstCh = needle[0];
    uint maxStart = hLen - nLen;
    for ( uint start = 0; start <= maxStart; start++ )
    {
        if ( haystack[start] != firstCh )
            continue;

        uint hi = start;
        uint ni = 0;
        bool ok = true;

        while ( ni < nLen )
        {
            uint8 ch = needle[ni];
            uint nCount = 0;
            while ( ni < nLen && needle[ni] == ch )
            {
                ni++;
                nCount++;
            }

            uint hCount = 0;
            while ( hi < hLen && haystack[hi] == ch )
            {
                hi++;
                hCount++;
            }

            if ( hCount < nCount )
            {
                ok = false;
                break;
            }
        }

        if ( ok )
            return true;
    }
    return false;
}

WfModSlurRule @WF_Mod_EvaluateVariant( const String &in variant )
{
    String[] tokens;
    WF_Mod_TokenizeAlnum( variant, tokens );
    uint tokCount = tokens.length();
    if ( tokCount == 0 )
        return null;

    String fullJoined = "";
    String fullCollapsed = "";
    for ( uint i = 0; i < tokCount; i++ )
    {
        if ( i > 0 )
            fullJoined += " ";
        fullJoined += tokens[i];
        fullCollapsed += tokens[i];
    }

    if ( WF_Mod_IsAllowlisted( fullJoined ) || WF_Mod_IsAllowlisted( fullCollapsed ) )
        return null;

    String[] unmasked;
    String collapsed = "";
    for ( uint i = 0; i < tokCount; i++ )
    {
        if ( WF_Mod_IsAllowlisted( tokens[i] ) )
            continue;
        uint pos = unmasked.length();
        unmasked.resize( pos + 1 );
        unmasked[pos] = tokens[i];
        collapsed += tokens[i];
    }

    uint uCount = unmasked.length();
    if ( uCount == 0 )
        return null;

    uint ruleCount = g_wfModSlurRules.length();
    for ( uint r = 0; r < ruleCount; r++ )
    {
        WfModSlurRule @rule = @g_wfModSlurRules[r];
        if ( rule.normalizedTerm.empty() )
            continue;

        if ( rule.isWordMode )
        {
            String[] ruleTokens;
            WF_Mod_TokenizeAlnum( rule.normalizedTerm, ruleTokens );
            uint rtCount = ruleTokens.length();
            if ( rtCount == 0 || rtCount > uCount )
                continue;

            uint maxIdx = uCount - rtCount;
            for ( uint i = 0; i <= maxIdx; i++ )
            {
                bool allMatch = true;
                for ( uint j = 0; j < rtCount; j++ )
                {
                    if ( !WF_Mod_MatchesTokenStretched( unmasked[i + j], ruleTokens[j] ) )
                    {
                        allMatch = false;
                        break;
                    }
                }
                if ( allMatch )
                    return @rule;
            }
        }
        else
        {
            if ( WF_Mod_ContainsSubstringStretched( collapsed, rule.normalizedTerm ) )
                return @rule;
        }
    }

    return null;
}

WfModSlurRule @WF_Mod_MatchSlur( const String &in rawText )
{
    if ( rawText.empty() || g_wfModSlurRules.length() == 0 )
        return null;

    String stripped = WF_Mod_StripColors( rawText );
    String base = WF_Mod_FoldUtf8AndLower( stripped );

    String v1 = WF_Mod_FoldLeet( base, "i", "i", "l" );
    WfModSlurRule @hit = @WF_Mod_EvaluateVariant( v1 );
    if ( @hit != null )
        return @hit;

    String v2 = WF_Mod_FoldLeet( base, "l", "i", "l" );
    if ( v2 != v1 )
    {
        @hit = @WF_Mod_EvaluateVariant( v2 );
        if ( @hit != null )
            return @hit;
    }

    String v3 = WF_Mod_FoldLeet( base, "i", "i", "i" );
    if ( v3 != v1 && v3 != v2 )
    {
        @hit = @WF_Mod_EvaluateVariant( v3 );
        if ( @hit != null )
            return @hit;
    }

    String v4 = WF_Mod_FoldLeet( base, "l", "l", "l" );
    if ( v4 != v1 && v4 != v2 && v4 != v3 )
    {
        @hit = @WF_Mod_EvaluateVariant( v4 );
        if ( @hit != null )
            return @hit;
    }

    return null;
}

// ---------------------------------------------------------------------------
// Ban Lookup & Event Telemetry Writer
// ---------------------------------------------------------------------------

bool WF_Mod_IsSteamIdBanned( const String &in steamId )
{
    if ( steamId.empty() )
        return false;

    uint count = g_wfModBans.length();
    for ( uint i = 0; i < count; i++ )
    {
        if ( g_wfModBans[i].steamId == steamId )
        {
            int64 exp = g_wfModBans[i].expiresAt;
            if ( exp == 0 || int64( localTime ) < exp )
                return true;
        }
    }
    return false;
}

void WF_Mod_EmitEvent(
    const String &in eventType,
    const String &in steamId,
    const String &in playerNameRaw,
    const String &in channel,
    const String &in offendingText,
    int matchedRuleId,
    const String &in matchedTerm )
{
    g_wfModEventSeq++;
    String cleanName = WF_Mod_StripColors( playerNameRaw );
    if ( cleanName.empty() )
        cleanName = "Player";
    String safeRawName = playerNameRaw.empty() ? "Player" : playerNameRaw;
    if ( safeRawName.len() > 128 )
        safeRawName = safeRawName.substr( 0, 128 );
    if ( cleanName.len() > 128 )
        cleanName = cleanName.substr( 0, 128 );

    String safeOffending = offendingText;
    if ( safeOffending.len() > 512 )
        safeOffending = safeOffending.substr( 0, 512 );

    String json = "{";
    json += "\"eventType\":" + WF_Ranked_JsonString( eventType );
    json += ",\"steamId\":" + WF_Ranked_JsonNullableString( steamId );
    json += ",\"playerNameRaw\":" + WF_Ranked_JsonString( safeRawName );
    json += ",\"playerNameClean\":" + WF_Ranked_JsonString( cleanName );
    json += ",\"channel\":" + WF_Ranked_JsonString( channel );
    json += ",\"offendingText\":" + WF_Ranked_JsonNullableString( safeOffending );
    json += ",\"matchedRuleId\":" + ( matchedRuleId > 0 ? ( "" + matchedRuleId ) : "null" );
    json += ",\"matchedTerm\":" + WF_Ranked_JsonNullableString( matchedTerm );
    json += ",\"occurredAt\":" + WF_Ranked_JsonString( WF_Ranked_FormatIsoUtc( localTime ) );
    json += "}\n";

    String filename = "ranked/mod_events/" + localTime + "_" + g_wfModEventSeq + "_" + WF_Ranked_RandomHex6() + ".json";
    G_WriteFile( filename, json );
}

// ---------------------------------------------------------------------------
// Client Ban, Name Slur & Chat Slur Enforcement
// ---------------------------------------------------------------------------

void WF_Ranked_Moderation_EnforceClients()
{
    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c == null || c.state() < CS_CONNECTED )
        {
            if ( uint( i ) < g_wfModLastCheckedName.length() )
                g_wfModLastCheckedName[i] = "";
            continue;
        }

        if ( c.isBot() )
            continue;

        if ( levelTime - g_wfModLastKickTime[i] < WF_RANKED_MOD_KICK_COOLDOWN_MS )
            continue;

        String steamId = WF_Ranked_ExtractSteamId( @c );
        if ( !steamId.empty() && WF_Mod_IsSteamIdBanned( steamId ) )
        {
            g_wfModLastKickTime[i] = levelTime;
            WF_Mod_EmitEvent( "ban_kick", steamId, c.name, "connect", "", 0, "" );
            G_Print( "[warfork-ranked] Kicking banned SteamID " + steamId + "\n" );
            c.dropClient( "You are banned from Warfork Ranked servers." );
            continue;
        }

        String rawName = c.name;
        if ( rawName != g_wfModLastCheckedName[i] )
        {
            g_wfModLastCheckedName[i] = rawName;
            WfModSlurRule @matched = @WF_Mod_MatchSlur( rawName );
            if ( @matched != null )
            {
                g_wfModLastKickTime[i] = levelTime;
                WF_Mod_EmitEvent( "slur_name_kick", steamId, rawName, "name", rawName, matched.id, matched.normalizedTerm );
                G_Print( "[warfork-ranked] Kicked client slot " + i + " for prohibited language in player name (rule #" + matched.id + ")\n" );
                G_PrintMsg( null, "^5[Warfork Ranked]^7 A player was kicked for prohibited language\n" );
                c.dropClient( "Kicked: Prohibited language in player name." );
                continue;
            }
        }
    }
}

String WF_Mod_SanitizeChatText( const String &in rawArgs )
{
    String text = rawArgs;
    if ( text.len() >= 2 && text[0] == 34 && text[text.len() - 1] == 34 )
        text = text.substr( 1, text.len() - 2 );

    String outStr = "";
    uint length = text.len();
    if ( length > WF_RANKED_CHAT_MAX_BYTES )
        length = WF_RANKED_CHAT_MAX_BYTES;

    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = text[i];
        if ( ch < 32 || ch == 127 )
            continue;
        if ( ch == 34 ) // '"' -> '\''
            outStr += "'";
        else
            outStr += text.substr( i, 1 );
    }
    return outStr;
}

bool WF_Mod_CheckChatFlood( int slot )
{
    if ( slot < 0 || uint( slot ) >= g_wfChatWindowStart.length() )
        return false;

    Cvar maxMsgsCvar( "g_floodprotection_messages", "4", 0 );
    Cvar secsCvar( "g_floodprotection_seconds", "4", 0 );
    int maxMsgs = maxMsgsCvar.integer;
    int windowSec = secsCvar.integer;
    if ( maxMsgs <= 0 || windowSec <= 0 )
        return false;

    int64 windowMs = int64( windowSec ) * 1000;
    if ( levelTime - g_wfChatWindowStart[slot] >= windowMs )
    {
        g_wfChatWindowStart[slot] = levelTime;
        g_wfChatWindowCount[slot] = 1;
        return false;
    }

    g_wfChatWindowCount[slot] += 1;
    return g_wfChatWindowCount[slot] > maxMsgs;
}

bool WF_Ranked_Moderation_OnChatCommand( Client @client, const String &in cmdString, const String &in argsString )
{
    if ( @client == null )
        return true;

    Entity @senderEnt = @client.getEnt();
    if ( @senderEnt == null )
        return true;

    String text = WF_Mod_SanitizeChatText( argsString );
    if ( text.empty() )
        return true;

    // 1. Check slur BEFORE flood/mute so prohibited language is always caught and suppressed
    WfModSlurRule @matched = @WF_Mod_MatchSlur( text );
    if ( @matched != null )
    {
        int slot = senderEnt.playerNum;
        if ( slot >= 0 && uint( slot ) < g_wfModLastKickTime.length() )
            g_wfModLastKickTime[slot] = levelTime;

        String steamId = WF_Ranked_ExtractSteamId( @client );
        WF_Mod_EmitEvent( "slur_chat_kick", steamId, client.name, cmdString, text, matched.id, matched.normalizedTerm );
        G_Print( "[warfork-ranked] Kicked client slot " + slot + " for prohibited language in " + cmdString + " (rule #" + matched.id + ")\n" );
        G_PrintMsg( null, "^5[Warfork Ranked]^7 A player was kicked for prohibited language\n" );
        client.dropClient( "Kicked: Prohibited language in chat." );
        return true;
    }

    // 2. Respect server mute and basic flood protection
    if ( client.muted != 0 )
        return true;

    if ( WF_Mod_CheckChatFlood( senderEnt.playerNum ) )
        return true;

    // 3. Relay clean chat message identically to native G_ChatMsg()
    bool teamOnly = ( cmdString == "say_team" );
    int entNum = senderEnt.playerNum + 1;
    String wireCmd = ( teamOnly ? "tch " : "ch " ) + entNum + " \"" + text + "\"";

    if ( teamOnly )
    {
        String tag = ( senderEnt.team == TEAM_SPECTATOR ) ? "SPEC" : "TEAM";
        G_Print( "^3[" + tag + "]^7" + client.name + "^3: " + text + "\n" );
        for ( int i = 0; i < maxClients; i++ )
        {
            Client @target = @G_GetClient( i );
            if ( @target == null || target.state() < CS_CONNECTED )
                continue;
            Entity @tEnt = @target.getEnt();
            if ( @tEnt != null && tEnt.team == senderEnt.team )
                target.execGameCommand( wireCmd );
        }
    }
    else
    {
        G_Print( client.name + "^2: " + text + "\n" );
        for ( int i = 0; i < maxClients; i++ )
        {
            Client @target = @G_GetClient( i );
            if ( @target == null || target.state() < CS_CONNECTED )
                continue;
            target.execGameCommand( wireCmd );
        }
    }

    return true;
}

void WF_Ranked_Moderation_OnThink()
{
    if ( levelTime - g_wfLastModReloadTime >= int64( WF_RANKED_MOD_RELOAD_MS ) )
    {
        g_wfLastModReloadTime = levelTime;
        WF_Ranked_ReloadModerationIfChanged( false );
    }

    if ( levelTime - g_wfLastModEnforceTime >= int64( WF_RANKED_MOD_ENFORCE_MS ) )
    {
        g_wfLastModEnforceTime = levelTime;
        WF_Ranked_Moderation_EnforceClients();
    }
}
