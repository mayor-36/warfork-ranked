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
String[] g_wfModAllowlistCollapsed;
uint g_wfModMaxAllowWords = 1;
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
    g_wfModAllowlistCollapsed.resize( 0 );
    g_wfModMaxAllowWords = 1;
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
    return WF_Ranked_ParseInt64( s );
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
    String[] nextAllowCollapsed;
    uint nextMaxAllowWords = 1;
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
        else if ( tag == "BAN" )
        {
            String tokSid = line.getToken( 1 );
            String tokExp = line.getToken( 2 );
            if ( tokSid.empty() || tokExp.empty() )
                continue;

            int64 parsedExp = WF_Mod_ParseInt64( tokExp );
            if ( parsedExp < 0 )
                continue;

            WfModBanEntry ban;
            ban.steamId = tokSid;
            ban.expiresAt = parsedExp;
            uint bpos = nextBans.length();
            nextBans.resize( bpos + 1 );
            nextBans[bpos] = ban;
        }
        else if ( tag == "ALLOW" )
        {
            String tokTerm = line.getToken( 1 );
            if ( tokTerm.empty() )
                continue;

            String lowerTerm = tokTerm.tolower();
            String collapsedTerm = "";
            uint wordCount = 1;
            for ( uint c = 0; c < lowerTerm.len(); c++ )
            {
                if ( lowerTerm[c] == 32 )
                    wordCount++;
                else
                    collapsedTerm += lowerTerm.substr( c, 1 );
            }
            if ( wordCount > nextMaxAllowWords )
                nextMaxAllowWords = wordCount;

            uint apos = nextAllow.length();
            nextAllow.resize( apos + 1 );
            nextAllow[apos] = lowerTerm;
            nextAllowCollapsed.resize( apos + 1 );
            nextAllowCollapsed[apos] = collapsedTerm;
        }
        else if ( tag == "SLUR" )
        {
            String tokId = line.getToken( 1 );
            String tokMode = line.getToken( 2 );
            String tokTerm = line.getToken( 3 );
            if ( tokId.empty() || tokMode.empty() || tokTerm.empty() )
                continue;

            WfModSlurRule rule;
            rule.id = tokId.toInt();
            rule.isWordMode = ( tokMode.tolower() == "word" );
            rule.normalizedTerm = tokTerm.tolower();
            uint rpos = nextRules.length();
            nextRules.resize( rpos + 1 );
            nextRules[rpos] = rule;
        }
    }

    g_wfModBans = nextBans;
    g_wfModSlurRules = nextRules;
    g_wfModAllowlist = nextAllow;
    g_wfModAllowlistCollapsed = nextAllowCollapsed;
    g_wfModMaxAllowWords = nextMaxAllowWords;
    if ( !nextVersion.empty() )
        g_wfModVersion = nextVersion;

    // Re-evaluate all connected names whenever slur rules update
    for ( int i = 0; i < maxClients; i++ )
        g_wfModLastCheckedName[i] = "";
}

// ---------------------------------------------------------------------------
// Warfork Color Stripping, Homoglyph Folding, Wildcard & Run-Length Matcher
// ---------------------------------------------------------------------------

const String WF_MOD_LOWER_ALPHA = "abcdefghijklmnopqrstuvwxyz";
const String WF_MOD_FULLWIDTH_ASCII = "!\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~";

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

String WF_Mod_FoldUtf8CasePreserving( const String &in stripped, bool &out hasRlo )
{
    hasRlo = false;
    String outStr = "";
    uint length = stripped.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 b0 = stripped[i];

        // 4-byte UTF-8: Invisible Unicode Tags (U+E0000..E007F) & Variation Selectors (U+E0100..E01EF)
        if ( b0 == 0xF3 && i + 3 < length )
        {
            uint8 b1 = stripped[i + 1];
            uint8 b2 = stripped[i + 2];
            uint8 b3 = stripped[i + 3];
            if ( b1 == 0xA0
                && ( ( b2 >= 0x80 && b2 <= 0x81 ) || ( b2 >= 0x84 && b2 <= 0x87 ) )
                && ( b3 & 0xC0 ) == 0x80 )
            {
                i += 3;
                continue;
            }
        }

        // 4-byte UTF-8: Squared, Negative Circled, Negative Squared & Regional Indicators
        if ( b0 == 0xF0 && i + 3 < length )
        {
            uint8 b1 = stripped[i + 1];
            uint8 b2 = stripped[i + 2];
            uint8 b3 = stripped[i + 3];
            if ( b1 == 0x9F )
            {
                if ( b2 == 0x84 && b3 >= 0xB0 && b3 <= 0xBF )
                {
                    outStr += WF_MOD_LOWER_ALPHA.substr( b3 - 0xB0, 1 );
                    i += 3;
                    continue;
                }
                if ( b2 == 0x85 )
                {
                    if ( b3 >= 0x80 && b3 <= 0x89 )
                    {
                        outStr += WF_MOD_LOWER_ALPHA.substr( 16 + ( b3 - 0x80 ), 1 );
                        i += 3;
                        continue;
                    }
                    if ( b3 >= 0x90 && b3 <= 0xA9 )
                    {
                        outStr += WF_MOD_LOWER_ALPHA.substr( b3 - 0x90, 1 );
                        i += 3;
                        continue;
                    }
                    if ( b3 >= 0xB0 && b3 <= 0xBF )
                    {
                        outStr += WF_MOD_LOWER_ALPHA.substr( b3 - 0xB0, 1 );
                        i += 3;
                        continue;
                    }
                }
                if ( b2 == 0x86 && b3 >= 0x80 && b3 <= 0x89 )
                {
                    outStr += WF_MOD_LOWER_ALPHA.substr( 16 + ( b3 - 0x80 ), 1 );
                    i += 3;
                    continue;
                }
                if ( b2 == 0x87 && b3 >= 0xA6 && b3 <= 0xBF )
                {
                    outStr += WF_MOD_LOWER_ALPHA.substr( b3 - 0xA6, 1 );
                    i += 3;
                    continue;
                }
            }
        }

        // 3-byte UTF-8: invisibles, Bidi/RLO, Small Caps, Circled, Censor blocks, Fullwidth
        if ( ( b0 == 0xE1 || b0 == 0xE2 || b0 == 0xE3 || b0 == 0xEA || b0 == 0xEF ) && i + 2 < length )
        {
            uint8 b1 = stripped[i + 1];
            uint8 b2 = stripped[i + 2];

            if ( b0 == 0xE1 )
            {
                if ( ( b1 == 0x85 && ( b2 == 0x9F || b2 == 0xA0 ) )
                    || ( b1 == 0x9E && ( b2 == 0xB4 || b2 == 0xB5 ) )
                    || ( b1 == 0xA0 && b2 == 0x8E ) )
                {
                    i += 2;
                    continue;
                }
                if ( b1 == 0xB4 )
                {
                    if ( b2 == 0x80 ) { outStr += "a"; i += 2; continue; }
                    if ( b2 == 0x84 ) { outStr += "c"; i += 2; continue; }
                    if ( b2 == 0x85 ) { outStr += "d"; i += 2; continue; }
                    if ( b2 == 0x87 ) { outStr += "e"; i += 2; continue; }
                    if ( b2 == 0x8A ) { outStr += "j"; i += 2; continue; }
                    if ( b2 == 0x8B ) { outStr += "k"; i += 2; continue; }
                    if ( b2 == 0x8D ) { outStr += "m"; i += 2; continue; }
                    if ( b2 == 0x8F ) { outStr += "o"; i += 2; continue; }
                    if ( b2 == 0x98 ) { outStr += "p"; i += 2; continue; }
                    if ( b2 == 0x9B ) { outStr += "t"; i += 2; continue; }
                    if ( b2 == 0x9C ) { outStr += "u"; i += 2; continue; }
                    if ( b2 == 0xA0 ) { outStr += "v"; i += 2; continue; }
                    if ( b2 == 0xA1 ) { outStr += "w"; i += 2; continue; }
                    if ( b2 == 0xA2 ) { outStr += "z"; i += 2; continue; }
                }
            }
            else if ( b0 == 0xE2 )
            {
                if ( b1 == 0x80 )
                {
                    if ( b2 == 0xAE )
                    {
                        hasRlo = true;
                        i += 2;
                        continue;
                    }
                    if ( ( b2 >= 0x8B && b2 <= 0x8F ) || ( b2 >= 0xAA && b2 <= 0xAD ) )
                    {
                        i += 2;
                        continue;
                    }
                    if ( b2 == 0xA2 ) { outStr += "*"; i += 2; continue; } // •
                }
                else if ( b1 == 0x81 && b2 >= 0xA0 && b2 <= 0xAF )
                {
                    i += 2;
                    continue;
                }
                else if ( b1 == 0xA0 && b2 == 0x80 )
                {
                    // Braille Pattern Blank (U+2800)
                    i += 2;
                    continue;
                }
                else if ( b1 == 0x82 && b2 == 0xAC )
                {
                    outStr += "e"; // €
                    i += 2;
                    continue;
                }
                else if ( b1 == 0x88 && b2 == 0x97 )
                {
                    outStr += "*"; // ∗
                    i += 2;
                    continue;
                }
                else if ( b1 == 0x92 && b2 >= 0xB6 && b2 <= 0xBF )
                {
                    outStr += WF_MOD_LOWER_ALPHA.substr( b2 - 0xB6, 1 ); // Ⓐ-Ⓙ
                    i += 2;
                    continue;
                }
                else if ( b1 == 0x93 )
                {
                    if ( b2 >= 0x80 && b2 <= 0x8F )
                    {
                        outStr += WF_MOD_LOWER_ALPHA.substr( 10 + ( b2 - 0x80 ), 1 ); // Ⓚ-Ⓩ
                        i += 2;
                        continue;
                    }
                    if ( b2 >= 0x90 && b2 <= 0xA9 )
                    {
                        outStr += WF_MOD_LOWER_ALPHA.substr( b2 - 0x90, 1 ); // ⓐ-ⓩ
                        i += 2;
                        continue;
                    }
                }
                else if ( b1 == 0x96 && ( b2 == 0x88 || ( b2 >= 0x91 && b2 <= 0x93 ) || b2 == 0xA0 || b2 == 0xAA || b2 == 0xCF ) )
                {
                    outStr += "*"; // █ ░ ▒ ▓ ■ ▪ ●
                    i += 2;
                    continue;
                }
                else if ( b1 == 0x98 && ( b2 == 0x85 || b2 == 0x86 ) )
                {
                    outStr += "*"; // ★ ☆
                    i += 2;
                    continue;
                }
                else if ( b1 == 0x9C && ( b2 == 0xB1 || b2 == 0xB3 ) )
                {
                    outStr += "*"; // ✱ ✳
                    i += 2;
                    continue;
                }
            }
            else if ( b0 == 0xE3 && b1 == 0x85 && b2 == 0xA4 )
            {
                i += 2; // Hangul filler
                continue;
            }
            else if ( b0 == 0xEA )
            {
                if ( b1 == 0x9C && b2 == 0xB0 ) { outStr += "f"; i += 2; continue; } // ꜰ
                if ( b1 == 0x9C && b2 == 0xB1 ) { outStr += "s"; i += 2; continue; } // ꜱ
                if ( b1 == 0x9E && b2 == 0xAF ) { outStr += "q"; i += 2; continue; } // ꞯ
            }
            else if ( b0 == 0xEF )
            {
                if ( ( b1 == 0xBB && b2 == 0xBF )
                    || ( b1 == 0xB8 && b2 >= 0x80 && b2 <= 0x8F )
                    || ( b1 == 0xBE && b2 == 0xA0 ) )
                {
                    i += 2;
                    continue;
                }
                if ( b1 == 0xBC && b2 >= 0x81 && b2 <= 0xBF )
                {
                    outStr += WF_MOD_FULLWIDTH_ASCII.substr( b2 - 0x81, 1 );
                    i += 2;
                    continue;
                }
                if ( b1 == 0xBD && b2 >= 0x80 && b2 <= 0x9E )
                {
                    outStr += WF_MOD_FULLWIDTH_ASCII.substr( 63 + ( b2 - 0x80 ), 1 );
                    i += 2;
                    continue;
                }
            }
        }

        // 2-byte UTF-8: soft hyphen, combining marks, Latin-1 accented, Latin-Ext, IPA, Greek, Cyrillic, Armenian
        if ( ( b0 >= 0xC2 && b0 <= 0xD8 ) && i + 1 < length )
        {
            uint8 b1 = stripped[i + 1];

            if ( b0 == 0xCC && b1 >= 0x80 && b1 <= 0xBF ) { i += 1; continue; } // combining diacritics
            if ( b0 == 0xCD && b1 >= 0x80 && b1 <= 0xAF ) { i += 1; continue; } // combining diacritics / CGJ
            if ( b0 == 0xD8 && b1 == 0x9C ) { i += 1; continue; } // Arabic letter mark

            if ( b0 == 0xC2 )
            {
                if ( b1 == 0xAD ) { i += 1; continue; } // soft hyphen
                if ( b1 == 0xA2 ) { outStr += "c"; i += 1; continue; } // ¢
                if ( b1 == 0xA3 ) { outStr += "l"; i += 1; continue; } // £
                if ( b1 == 0xA5 ) { outStr += "y"; i += 1; continue; } // ¥
                if ( b1 == 0xA7 ) { outStr += "s"; i += 1; continue; } // §
                if ( b1 == 0xA9 ) { outStr += "c"; i += 1; continue; } // ©
                if ( b1 == 0xAE ) { outStr += "r"; i += 1; continue; } // ®
                if ( b1 == 0xB5 ) { outStr += "u"; i += 1; continue; } // µ
            }
            else if ( b0 == 0xC3 )
            {
                if ( ( b1 >= 0x80 && b1 <= 0x85 ) || ( b1 >= 0xA0 && b1 <= 0xA5 ) ) { outStr += "a"; i += 1; continue; }
                if ( b1 == 0x86 || b1 == 0xA6 ) { outStr += "ae"; i += 1; continue; }
                if ( b1 == 0x87 || b1 == 0xA7 ) { outStr += "c"; i += 1; continue; }
                if ( ( b1 >= 0x88 && b1 <= 0x8B ) || ( b1 >= 0xA8 && b1 <= 0xAB ) ) { outStr += "e"; i += 1; continue; }
                if ( ( b1 >= 0x8C && b1 <= 0x8F ) || ( b1 >= 0xAC && b1 <= 0xAF ) ) { outStr += "i"; i += 1; continue; }
                if ( b1 == 0x90 || b1 == 0xB0 ) { outStr += "d"; i += 1; continue; }
                if ( b1 == 0x91 || b1 == 0xB1 ) { outStr += "n"; i += 1; continue; }
                if ( ( b1 >= 0x92 && b1 <= 0x96 ) || b1 == 0x98 || ( b1 >= 0xB2 && b1 <= 0xB6 ) || b1 == 0xB8 ) { outStr += "o"; i += 1; continue; }
                if ( b1 == 0x97 ) { outStr += "*"; i += 1; continue; } // ×
                if ( ( b1 >= 0x99 && b1 <= 0x9C ) || ( b1 >= 0xB9 && b1 <= 0xBC ) ) { outStr += "u"; i += 1; continue; }
                if ( b1 == 0x9D || b1 == 0xBD || b1 == 0xBF ) { outStr += "y"; i += 1; continue; }
                if ( b1 == 0x9F ) { outStr += "ss"; i += 1; continue; } // ß
            }
            else if ( b0 == 0xC4 )
            {
                if ( b1 == 0x90 || b1 == 0x91 ) { outStr += "d"; i += 1; continue; } // Đ, đ
                if ( b1 == 0xB1 ) { outStr += "i"; i += 1; continue; } // ı
            }
            else if ( b0 == 0xC5 )
            {
                if ( b1 == 0x81 || b1 == 0x82 ) { outStr += "l"; i += 1; continue; } // Ł, ł
                if ( b1 == 0x8B ) { outStr += "n"; i += 1; continue; } // ŋ
                if ( b1 == 0xBF ) { outStr += "s"; i += 1; continue; } // ſ
            }
            else if ( b0 == 0xC7 && b1 == 0xAB )
            {
                outStr += "q"; i += 1; continue; // ǫ
            }
            else if ( b0 == 0xC9 )
            {
                if ( b1 == 0x91 ) { outStr += "a"; i += 1; continue; } // ɑ
                if ( b1 == 0xA1 || b1 == 0xA2 ) { outStr += "g"; i += 1; continue; } // ɡ, ɢ
                if ( b1 == 0xA9 || b1 == 0xAA ) { outStr += "i"; i += 1; continue; } // ɩ, ɪ
                if ( b1 == 0xB4 ) { outStr += "n"; i += 1; continue; } // ɴ
            }
            else if ( b0 == 0xCA )
            {
                if ( b1 == 0x80 ) { outStr += "r"; i += 1; continue; } // ʀ
                if ( b1 == 0x8F ) { outStr += "y"; i += 1; continue; } // ʏ
                if ( b1 == 0x99 ) { outStr += "b"; i += 1; continue; } // ʙ
                if ( b1 == 0x9C ) { outStr += "h"; i += 1; continue; } // ʜ
                if ( b1 == 0x9F ) { outStr += "l"; i += 1; continue; } // ʟ
            }
            else if ( b0 == 0xCE )
            {
                if ( b1 == 0x91 || b1 == 0xB1 ) { outStr += "a"; i += 1; continue; } // Α, α
                if ( b1 == 0x92 || b1 == 0xB2 ) { outStr += "b"; i += 1; continue; } // Β, β
                if ( b1 == 0x95 || b1 == 0xB5 ) { outStr += "e"; i += 1; continue; } // Ε, ε
                if ( b1 == 0x97 ) { outStr += "h"; i += 1; continue; } // Η
                if ( b1 == 0xB7 ) { outStr += "n"; i += 1; continue; } // η
                if ( b1 == 0x99 || b1 == 0xB9 ) { outStr += "i"; i += 1; continue; } // Ι, ι
                if ( b1 == 0x9A || b1 == 0xBA ) { outStr += "k"; i += 1; continue; } // Κ, κ
                if ( b1 == 0x9C || b1 == 0xBC ) { outStr += "m"; i += 1; continue; } // Μ, μ
                if ( b1 == 0x9D ) { outStr += "n"; i += 1; continue; } // Ν
                if ( b1 == 0xBD ) { outStr += "v"; i += 1; continue; } // ν
                if ( b1 == 0x9F || b1 == 0xBF ) { outStr += "o"; i += 1; continue; } // Ο, ο
                if ( b1 == 0xA5 ) { outStr += "y"; i += 1; continue; } // Υ
            }
            else if ( b0 == 0xCF )
            {
                if ( b1 == 0x81 ) { outStr += "p"; i += 1; continue; } // ρ
                if ( b1 == 0x84 ) { outStr += "t"; i += 1; continue; } // τ
                if ( b1 == 0x85 ) { outStr += "u"; i += 1; continue; } // υ
                if ( b1 == 0x87 ) { outStr += "x"; i += 1; continue; } // χ
            }
            else if ( b0 == 0xD0 )
            {
                if ( b1 == 0x90 || b1 == 0xB0 ) { outStr += "a"; i += 1; continue; } // А, а
                if ( b1 == 0x92 || b1 == 0xB2 ) { outStr += "b"; i += 1; continue; } // В, в
                if ( b1 == 0x95 || b1 == 0xB5 || b1 == 0x81 ) { outStr += "e"; i += 1; continue; } // Е, е, Ё
                if ( b1 == 0x9D || b1 == 0xBD ) { outStr += "h"; i += 1; continue; } // Н, н
                if ( b1 == 0x86 || b1 == 0x87 ) { outStr += "i"; i += 1; continue; } // І, Ї
                if ( b1 == 0x88 ) { outStr += "j"; i += 1; continue; } // Ј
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
                if ( b1 == 0x98 ) { outStr += "j"; i += 1; continue; } // ј
            }
            else if ( b0 == 0xD3 )
            {
                if ( b1 == 0x80 || b1 == 0x8F ) { outStr += "l"; i += 1; continue; } // Ӏ, ӏ
            }
            else if ( b0 == 0xD4 && b1 == 0x81 )
            {
                outStr += "d"; i += 1; continue; // ԁ
            }
            else if ( b0 == 0xD5 && ( b1 == 0xB8 || b1 == 0xBC ) )
            {
                outStr += "n"; i += 1; continue; // ո, ռ
            }
            else if ( b0 == 0xD6 && b1 == 0x85 )
            {
                outStr += "o"; i += 1; continue; // օ
            }
        }

        // Preserve ASCII case (lowercased after visual-confusable cloning)
        outStr += stripped.substr( i, 1 );
    }
    return outStr;
}

bool WF_Mod_IsAsciiLetter( uint8 ch )
{
    return ( ch >= 65 && ch <= 90 ) || ( ch >= 97 && ch <= 122 );
}

bool WF_Mod_IsCensorAdjacentByte( uint8 ch )
{
    return ( ch >= 65 && ch <= 90 )
        || ( ch >= 97 && ch <= 122 )
        || ( ch >= 48 && ch <= 57 )
        || ch == 64 || ch == 36 || ch == 33 || ch == 124 || ch == 43 || ch == 42 || ch == 35; // @ $ ! | + * #
}

String WF_Mod_NormalizeCensorSymbols( const String &in casePreserved )
{
    String outStr = "";
    uint length = casePreserved.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = casePreserved[i];
        if ( ch == 35 ) // '#'
        {
            uint runEnd = i;
            while ( runEnd + 1 < length && casePreserved[runEnd + 1] == 35 )
                runEnd++;
            bool beforeOk = ( i > 0 ) && ( WF_Mod_IsAsciiLetter( casePreserved[i - 1] ) || casePreserved[i - 1] == 42 );
            bool afterOk = ( runEnd + 1 < length ) && ( WF_Mod_IsAsciiLetter( casePreserved[runEnd + 1] ) || casePreserved[runEnd + 1] == 42 );
            uint count = runEnd - i + 1;
            if ( beforeOk || afterOk )
            {
                for ( uint k = 0; k < count; k++ ) outStr += "*";
            }
            else
            {
                for ( uint k = 0; k < count; k++ ) outStr += "#";
            }
            i = runEnd;
            continue;
        }
        if ( ch == 63 ) // '?'
        {
            uint runEnd = i;
            while ( runEnd + 1 < length && casePreserved[runEnd + 1] == 63 )
                runEnd++;
            bool beforeOk = ( i > 0 ) && WF_Mod_IsCensorAdjacentByte( casePreserved[i - 1] );
            bool afterOk = ( runEnd + 1 < length ) && WF_Mod_IsCensorAdjacentByte( casePreserved[runEnd + 1] );
            uint count = runEnd - i + 1;
            if ( beforeOk && afterOk )
            {
                for ( uint k = 0; k < count; k++ ) outStr += "*";
            }
            else
            {
                for ( uint k = 0; k < count; k++ ) outStr += "?";
            }
            i = runEnd;
            continue;
        }
        outStr += casePreserved.substr( i, 1 );
    }
    return outStr;
}

bool WF_Mod_ContainsByte( const String &in s, uint8 target )
{
    uint length = s.len();
    for ( uint i = 0; i < length; i++ )
    {
        if ( s[i] == target )
            return true;
    }
    return false;
}

String WF_Mod_ReplaceByte( const String &in s, uint8 fromByte, const String &in toChar )
{
    String outStr = "";
    uint length = s.len();
    for ( uint i = 0; i < length; i++ )
    {
        if ( s[i] == fromByte )
            outStr += toChar;
        else
            outStr += s.substr( i, 1 );
    }
    return outStr;
}

String WF_Mod_ReverseAsciiString( const String &in s )
{
    String outStr = "";
    uint length = s.len();
    for ( uint i = length; i > 0; i-- )
    {
        outStr += s.substr( i - 1, 1 );
    }
    return outStr;
}

bool WF_Mod_IsWordByte( uint8 ch )
{
    return ( ch >= 97 && ch <= 122 )
        || ( ch >= 48 && ch <= 57 )
        || ch == 64 || ch == 36 || ch == 33 || ch == 124 || ch == 43 || ch == 42; // @ $ ! | + *
}

String WF_Mod_FoldDigraphs( const String &in text )
{
    String outStr = "";
    uint length = text.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = text[i];
        if ( i + 1 < length )
        {
            uint8 nx = text[i + 1];
            if ( ch == 112 && nx == 104 ) { outStr += "f"; i += 1; continue; } // ph -> f
            if ( ch == 118 && nx == 118 ) { outStr += "w"; i += 1; continue; } // vv -> w
            if ( ch == 113 && nx == 113 ) { outStr += "gg"; i += 1; continue; } // qq -> gg
        }
        outStr += text.substr( i, 1 );
    }
    return outStr;
}

String WF_Mod_FoldLeet( const String &in base, const String &in mapOne, const String &in mapBang, const String &in mapPipe, bool mapCaretToA = false )
{
    String outStr = "";
    uint length = base.len();
    for ( uint i = 0; i < length; i++ )
    {
        // Multi-character ASCII art lookalikes (longest first)
        if ( i + 3 < length )
        {
            String s4 = base.substr( i, 4 );
            if ( s4 == "/\\/\\" || s4 == "|\\/|" ) { outStr += "m"; i += 3; continue; }
            if ( s4 == "\\/\\/" ) { outStr += "w"; i += 3; continue; }
        }
        if ( i + 2 < length )
        {
            String s3 = base.substr( i, 3 );
            if ( s3 == "|\\|" ) { outStr += "n"; i += 2; continue; }
            if ( s3 == "|_|" ) { outStr += "u"; i += 2; continue; }
            if ( s3 == "|-|" ) { outStr += "h"; i += 2; continue; }
        }
        if ( i + 1 < length )
        {
            String s2 = base.substr( i, 2 );
            if ( s2 == "/\\" ) { outStr += "a"; i += 1; continue; }
            if ( s2 == "\\/" ) { outStr += "v"; i += 1; continue; }
            if ( s2 == "|<" ) { outStr += "k"; i += 1; continue; }
            if ( s2 == "|)" ) { outStr += "d"; i += 1; continue; }
            if ( s2 == "|3" ) { outStr += "b"; i += 1; continue; }
            if ( s2 == "()" ) { outStr += "o"; i += 1; continue; }
        }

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
        else if ( ch == 54 ) { outStr += "g"; } // '6'
        else if ( ch == 55 || ch == 43 ) { outStr += "t"; } // '7', '+'
        else if ( ch == 56 ) { outStr += "b"; } // '8'
        else if ( ch == 57 ) { outStr += "g"; } // '9'
        else if ( ch == 94 && mapCaretToA ) { outStr += "a"; } // surviving '^'
        else
        {
            outStr += base.substr( i, 1 );
        }
    }
    return WF_Mod_FoldDigraphs( outStr );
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

void WF_Mod_TokenizeWildcard( const String &in text, String[] &out tokens )
{
    tokens.resize( 0 );
    String cur = "";
    uint length = text.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = text[i];
        bool isW = ( ch >= 97 && ch <= 122 ) || ( ch >= 48 && ch <= 57 ) || ch == 42;
        if ( isW )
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

void WF_Mod_SplitWhitespace( const String &in text, String[] &out chunks )
{
    chunks.resize( 0 );
    String cur = "";
    uint length = text.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = text[i];
        bool isWs = ( ch == 32 || ch == 9 || ch == 10 || ch == 13 );
        if ( !isWs )
        {
            cur += text.substr( i, 1 );
        }
        else if ( !cur.empty() )
        {
            uint pos = chunks.length();
            chunks.resize( pos + 1 );
            chunks[pos] = cur;
            cur = "";
        }
    }
    if ( !cur.empty() )
    {
        uint pos = chunks.length();
        chunks.resize( pos + 1 );
        chunks[pos] = cur;
    }
}

String WF_Mod_TrimOuterStars( const String &in token )
{
    uint start = 0;
    uint end = token.len();
    while ( start < end && token[start] == 42 ) start++;
    while ( end > start && token[end - 1] == 42 ) end--;
    return token.substr( start, end - start );
}

String WF_Mod_CollapseStars( const String &in text )
{
    String outStr = "";
    bool prevStar = false;
    uint length = text.len();
    for ( uint i = 0; i < length; i++ )
    {
        if ( text[i] == 42 )
        {
            if ( !prevStar )
            {
                outStr += "*";
                prevStar = true;
            }
        }
        else
        {
            outStr += text.substr( i, 1 );
            prevStar = false;
        }
    }
    return outStr;
}

bool WF_Mod_IsAllStars( const String &in token )
{
    uint length = token.len();
    if ( length == 0 )
        return false;
    for ( uint i = 0; i < length; i++ )
    {
        if ( token[i] != 42 )
            return false;
    }
    return true;
}

bool WF_Mod_IsAllowlisted( const String &in candidate )
{
    uint count = g_wfModAllowlist.length();
    for ( uint i = 0; i < count; i++ )
    {
        if ( g_wfModAllowlist[i] == candidate )
            return true;
        if ( i < g_wfModAllowlistCollapsed.length() && g_wfModAllowlistCollapsed[i] == candidate )
            return true;
    }
    return false;
}

String WF_Mod_GetAllowCandidateToken( const String &in tok, bool isWildcard )
{
    if ( !isWildcard || !WF_Mod_ContainsByte( tok, 42 ) )
        return tok;
    String trimmed = WF_Mod_TrimOuterStars( tok );
    if ( trimmed.empty() || WF_Mod_ContainsByte( trimmed, 42 ) )
        return "";
    return trimmed;
}

void WF_Mod_MaskAllowlistedTokens( const String[] &in tokens, String[] &out unmasked, bool isWildcard )
{
    unmasked.resize( 0 );
    uint tokCount = tokens.length();
    uint i = 0;
    while ( i < tokCount )
    {
        uint matchedSpanLen = 0;
        if ( g_wfModMaxAllowWords > 1 )
        {
            uint rem = tokCount - i;
            uint limit = ( g_wfModMaxAllowWords < rem ) ? g_wfModMaxAllowWords : rem;
            for ( uint spanLen = limit; spanLen >= 2; spanLen-- )
            {
                String spanJoined = "";
                String spanCollapsed = "";
                bool allValid = true;
                for ( uint k = 0; k < spanLen; k++ )
                {
                    String cand = WF_Mod_GetAllowCandidateToken( tokens[i + k], isWildcard );
                    if ( cand.empty() )
                    {
                        allValid = false;
                        break;
                    }
                    if ( k > 0 )
                        spanJoined += " ";
                    spanJoined += cand;
                    spanCollapsed += cand;
                }
                if ( allValid && ( WF_Mod_IsAllowlisted( spanJoined ) || WF_Mod_IsAllowlisted( spanCollapsed ) ) )
                {
                    matchedSpanLen = spanLen;
                    break;
                }
            }
        }

        if ( matchedSpanLen > 0 )
        {
            i += matchedSpanLen;
            continue;
        }

        String singleCand = WF_Mod_GetAllowCandidateToken( tokens[i], isWildcard );
        if ( !singleCand.empty() && WF_Mod_IsAllowlisted( singleCand ) )
        {
            i += 1;
            continue;
        }

        uint pos = unmasked.length();
        unmasked.resize( pos + 1 );
        unmasked[pos] = tokens[i];
        i += 1;
    }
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

bool WF_Mod_MatchesTokenWildcardCore( const String &in tok, const String &in needle )
{
    uint tLen = tok.len();
    uint nLen = needle.len();
    if ( nLen < 3 || tLen < 3 || !WF_Mod_ContainsByte( tok, 42 ) )
        return false;

    // 1. Exact-length star check (n****r, f****t, r****d, n***a, d**e, etc.)
    if ( tLen == nLen && nLen >= 4 && tok[0] == needle[0] && tok[nLen - 1] == needle[nLen - 1] )
    {
        uint stars = 0;
        uint lit = 0;
        bool exactOk = true;
        for ( uint i = 0; i < nLen; i++ )
        {
            uint8 ch = tok[i];
            if ( ch == 42 )
                stars++;
            else if ( ch == needle[i] )
                lit++;
            else
            {
                exactOk = false;
                break;
            }
        }
        if ( exactOk && stars >= 1 && lit >= 2 )
            return true;
    }

    // 2. Collapsed-star stretched DP
    String cpat = WF_Mod_CollapseStars( tok );
    uint pLen = cpat.len();
    if ( pLen > 160 || nLen > 80 )
        return false;

    int[] cur( nLen + 1 );
    int[] nxt( nLen + 1 );
    for ( uint k = 0; k <= nLen; k++ ) cur[k] = -1;
    cur[0] = 0;

    for ( uint pi = 0; pi < pLen; pi++ )
    {
        for ( uint k = 0; k <= nLen; k++ ) nxt[k] = -1;
        uint8 pch = cpat[pi];
        if ( pch == 42 )
        {
            int runningMax = -1;
            for ( uint ni = 0; ni <= nLen; ni++ )
            {
                if ( runningMax >= 0 && runningMax > nxt[ni] )
                    nxt[ni] = runningMax;
                if ( cur[ni] > runningMax )
                    runningMax = cur[ni];
            }
        }
        else
        {
            for ( uint ni = 0; ni <= nLen; ni++ )
            {
                int best = cur[ni];
                if ( best < 0 )
                    continue;

                if ( ni < nLen && needle[ni] == pch )
                {
                    if ( best + 1 > nxt[ni + 1] )
                        nxt[ni + 1] = best + 1;
                }
                if ( ni > 0 && pi > 0 && needle[ni - 1] == pch && cpat[pi - 1] == pch )
                {
                    if ( best > nxt[ni] )
                        nxt[ni] = best;
                }
            }
        }
        for ( uint k = 0; k <= nLen; k++ ) cur[k] = nxt[k];
    }

    int lit = cur[nLen];
    if ( lit < 0 )
        return false;

    bool firstLit = ( cpat[0] == needle[0] );
    bool lastLit = ( cpat[pLen - 1] == needle[nLen - 1] );

    if ( nLen == 3 )
        return firstLit && lastLit && lit >= 2;
    if ( nLen == 4 )
        return firstLit && lastLit && lit >= 3;
    if ( firstLit )
        return lit >= 3 && uint( lit ) * 2 >= nLen;
    return nLen >= 6 && lastLit && uint( lit ) >= nLen - 1;
}

bool WF_Mod_MatchesTokenWildcard( const String &in rawTok, const String &in needle )
{
    uint tLen = rawTok.len();
    uint nLen = needle.len();
    if ( nLen < 3 || tLen < 3 || !WF_Mod_ContainsByte( rawTok, 42 ) )
        return false;

    if ( rawTok[0] == 42 && rawTok[tLen - 1] == 42 )
    {
        String inner = WF_Mod_TrimOuterStars( rawTok );
        if ( !WF_Mod_ContainsByte( inner, 42 ) )
            return false;
        return WF_Mod_MatchesTokenWildcardCore( inner, needle );
    }

    return WF_Mod_MatchesTokenWildcardCore( rawTok, needle );
}

bool WF_Mod_ContainsSubstringWildcard( const String &in rawHaystack, const String &in needle )
{
    uint nLen = needle.len();
    if ( nLen < 5 || rawHaystack.len() < 5 || !WF_Mod_ContainsByte( rawHaystack, 42 ) )
        return false;

    String cpat = WF_Mod_CollapseStars( rawHaystack );
    uint pLen = cpat.len();
    if ( pLen > 256 || nLen > 80 )
        return false;

    uint8 firstCh = needle[0];
    uint8 lastCh = needle[nLen - 1];
    int[] noStar( nLen + 1 );
    int[] withStar( nLen + 1 );
    int[] nextNoStar( nLen + 1 );
    int[] nextWithStar( nLen + 1 );

    for ( uint start = 0; start < pLen; start++ )
    {
        if ( cpat[start] != firstCh )
            continue;
        if ( start > 0 && cpat[start - 1] == firstCh )
            continue;
        if ( pLen - start < 4 )
            break;

        for ( uint k = 0; k <= nLen; k++ )
        {
            noStar[k] = -1;
            withStar[k] = -1;
        }
        noStar[1] = 1;

        for ( uint pi = start + 1; pi < pLen; pi++ )
        {
            for ( uint k = 0; k <= nLen; k++ )
            {
                nextNoStar[k] = -1;
                nextWithStar[k] = -1;
            }
            uint8 pch = cpat[pi];
            bool anyReachable = false;

            if ( pch == 42 )
            {
                int runningMax = -1;
                for ( uint ni = 1; ni <= nLen; ni++ )
                {
                    if ( runningMax >= 0 )
                    {
                        nextWithStar[ni] = runningMax;
                        anyReachable = true;
                    }
                    if ( ni < nLen )
                    {
                        int best = noStar[ni];
                        if ( withStar[ni] > best ) best = withStar[ni];
                        if ( best > runningMax ) runningMax = best;
                    }
                }
            }
            else
            {
                for ( uint ni = 1; ni <= nLen; ni++ )
                {
                    int ns = noStar[ni];
                    if ( ns >= 0 )
                    {
                        if ( ni < nLen && needle[ni] == pch )
                        {
                            if ( ns + 1 > nextNoStar[ni + 1] )
                            {
                                nextNoStar[ni + 1] = ns + 1;
                                anyReachable = true;
                            }
                        }
                        if ( pi > start && needle[ni - 1] == pch && cpat[pi - 1] == pch )
                        {
                            if ( ns > nextNoStar[ni] )
                            {
                                nextNoStar[ni] = ns;
                                anyReachable = true;
                            }
                        }
                    }

                    int ws = withStar[ni];
                    if ( ws >= 0 )
                    {
                        if ( ni < nLen && needle[ni] == pch )
                        {
                            int newLit = ws + 1;
                            if ( ni + 1 == nLen && pch == lastCh && newLit >= 4 && uint( newLit ) * 3 >= nLen * 2 )
                                return true;
                            if ( newLit > nextWithStar[ni + 1] )
                            {
                                nextWithStar[ni + 1] = newLit;
                                anyReachable = true;
                            }
                        }
                        if ( pi > start && needle[ni - 1] == pch && cpat[pi - 1] == pch )
                        {
                            if ( ws > nextWithStar[ni] )
                            {
                                nextWithStar[ni] = ws;
                                anyReachable = true;
                            }
                        }
                    }
                }
            }

            if ( !anyReachable )
                break;

            for ( uint k = 0; k <= nLen; k++ )
            {
                noStar[k] = nextNoStar[k];
                withStar[k] = nextWithStar[k];
            }
        }
    }

    return false;
}

WfModSlurRule @WF_Mod_MatchWordRulesAgainstTokens( const String[] &in tokens, bool allowWildcard )
{
    uint uCount = tokens.length();
    if ( uCount == 0 )
        return null;

    uint ruleCount = g_wfModSlurRules.length();
    for ( uint r = 0; r < ruleCount; r++ )
    {
        WfModSlurRule @rule = @g_wfModSlurRules[r];
        if ( !rule.isWordMode || rule.normalizedTerm.empty() )
            continue;

        String[] ruleTokens;
        WF_Mod_TokenizeAlnum( rule.normalizedTerm, ruleTokens );
        uint rtCount = ruleTokens.length();
        if ( rtCount == 0 || rtCount > uCount )
            continue;

        uint maxIdx = uCount - rtCount;
        for ( uint i = 0; i <= maxIdx; i++ )
        {
            bool allMatch = true;
            bool hasWildcardInSpan = false;
            for ( uint j = 0; j < rtCount; j++ )
            {
                String tok = tokens[i + j];
                if ( WF_Mod_ContainsByte( tok, 42 ) )
                {
                    hasWildcardInSpan = true;
                    if ( !allowWildcard || !WF_Mod_MatchesTokenWildcard( tok, ruleTokens[j] ) )
                    {
                        allMatch = false;
                        break;
                    }
                }
                else if ( !WF_Mod_MatchesTokenStretched( tok, ruleTokens[j] ) )
                {
                    allMatch = false;
                    break;
                }
            }
            if ( allMatch && ( !allowWildcard || hasWildcardInSpan ) )
                return @rule;
        }
    }
    return null;
}

WfModSlurRule @WF_Mod_EvaluateVariant( const String &in variant )
{
    String[] tokens;
    WF_Mod_TokenizeAlnum( variant, tokens );
    uint tokCount = tokens.length();

    if ( tokCount > 0 )
    {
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
        WF_Mod_MaskAllowlistedTokens( tokens, unmasked, false );
        String collapsed = "";
        for ( uint i = 0; i < unmasked.length(); i++ )
            collapsed += unmasked[i];

        uint uCount = unmasked.length();
        if ( uCount > 0 )
        {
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

            // Spaced single-char runs for word rules (e.g. "k y s", "f a g", "g o d i e")
            uint runIdx = 0;
            while ( runIdx < uCount )
            {
                if ( unmasked[runIdx].len() != 1 )
                {
                    runIdx++;
                    continue;
                }
                uint runEnd = runIdx;
                while ( runEnd + 1 < uCount && unmasked[runEnd + 1].len() == 1 )
                    runEnd++;
                uint runLen = runEnd - runIdx + 1;
                if ( runLen >= 2 )
                {
                    String runWord = "";
                    for ( uint k = runIdx; k <= runEnd; k++ ) runWord += unmasked[k];
                    if ( !WF_Mod_IsAllowlisted( runWord ) )
                    {
                        for ( uint r = 0; r < ruleCount; r++ )
                        {
                            WfModSlurRule @rule = @g_wfModSlurRules[r];
                            if ( !rule.isWordMode || rule.normalizedTerm.empty() )
                                continue;
                            String[] ruleTokens;
                            WF_Mod_TokenizeAlnum( rule.normalizedTerm, ruleTokens );
                            if ( ruleTokens.length() == 1 )
                            {
                                if ( WF_Mod_MatchesTokenStretched( runWord, ruleTokens[0] ) )
                                    return @rule;
                            }
                            else if ( ruleTokens.length() > 1 && runLen >= 3 )
                            {
                                String joinedRule = "";
                                for ( uint k = 0; k < ruleTokens.length(); k++ ) joinedRule += ruleTokens[k];
                                if ( WF_Mod_MatchesTokenStretched( runWord, joinedRule ) )
                                    return @rule;
                            }
                        }
                    }
                }
                runIdx = runEnd + 1;
            }

            // Intra-word punctuation collapse for word rules (e.g. "f.a.g", "f.ag", "g.o d.i.e")
            String[] wsChunks;
            WF_Mod_SplitWhitespace( variant, wsChunks );
            String[] wsCollapsed;
            for ( uint c = 0; c < wsChunks.length(); c++ )
            {
                String[] subToks;
                WF_Mod_TokenizeAlnum( wsChunks[c], subToks );
                if ( subToks.length() == 0 ) continue;
                String joined = "";
                for ( uint s = 0; s < subToks.length(); s++ )
                {
                    if ( WF_Mod_IsAllowlisted( subToks[s] ) )
                        continue;
                    joined += subToks[s];
                }
                if ( joined.empty() || WF_Mod_IsAllowlisted( joined ) ) continue;
                uint pos = wsCollapsed.length();
                wsCollapsed.resize( pos + 1 );
                wsCollapsed[pos] = joined;
            }
            WfModSlurRule @wsHit = @WF_Mod_MatchWordRulesAgainstTokens( wsCollapsed, false );
            if ( @wsHit != null )
                return @wsHit;
        }
    }

    // Wildcard pass (only runs when '*' is present in variant)
    if ( !WF_Mod_ContainsByte( variant, 42 ) )
        return null;

    String[] wTokens;
    WF_Mod_TokenizeWildcard( variant, wTokens );
    if ( wTokens.length() == 0 )
        return null;

    String[] unmaskedW;
    WF_Mod_MaskAllowlistedTokens( wTokens, unmaskedW, true );

    uint uwCount = unmaskedW.length();
    if ( uwCount == 0 )
        return null;

    // Single-char / star-only runs (e.g. "n * g g e r" -> "n*gger", "f * g" -> "f*g")
    String[] singleRunW;
    {
        uint i = 0;
        while ( i < uwCount )
        {
            if ( unmaskedW[i].len() != 1 && !WF_Mod_IsAllStars( unmaskedW[i] ) )
            {
                i++;
                continue;
            }
            uint end = i;
            while ( end + 1 < uwCount && ( unmaskedW[end + 1].len() == 1 || WF_Mod_IsAllStars( unmaskedW[end + 1] ) ) )
                end++;
            if ( end - i + 1 >= 2 )
            {
                String joined = "";
                for ( uint k = i; k <= end; k++ ) joined += unmaskedW[k];
                if ( WF_Mod_ContainsByte( joined, 42 ) )
                {
                    uint pos = singleRunW.length();
                    singleRunW.resize( pos + 1 );
                    singleRunW[pos] = joined;
                }
            }
            i = end + 1;
        }
    }

    // Intra-word punctuation collapse preserving '*' (e.g. "n.*.g.g.e.r" -> "n*gger")
    String[] wsChunksW;
    WF_Mod_SplitWhitespace( variant, wsChunksW );
    String[] wsCollapsedW;
    for ( uint c = 0; c < wsChunksW.length(); c++ )
    {
        String[] wSubs;
        WF_Mod_TokenizeWildcard( wsChunksW[c], wSubs );
        if ( wSubs.length() == 0 ) continue;
        String joined = "";
        for ( uint s = 0; s < wSubs.length(); s++ )
        {
            String subTrim = WF_Mod_TrimOuterStars( wSubs[s] );
            if ( !subTrim.empty() && !WF_Mod_ContainsByte( subTrim, 42 ) && WF_Mod_IsAllowlisted( subTrim ) )
                continue;
            joined += wSubs[s];
        }
        if ( joined.empty() ) continue;
        String trimmed = WF_Mod_TrimOuterStars( joined );
        if ( !trimmed.empty() && !WF_Mod_ContainsByte( trimmed, 42 ) && WF_Mod_IsAllowlisted( trimmed ) )
            continue;
        uint pos = wsCollapsedW.length();
        wsCollapsedW.resize( pos + 1 );
        wsCollapsedW[pos] = joined;
    }

    // 1. Word rules with wildcards
    WfModSlurRule @wHit1 = @WF_Mod_MatchWordRulesAgainstTokens( unmaskedW, true );
    if ( @wHit1 != null ) return @wHit1;

    WfModSlurRule @wHit2 = @WF_Mod_MatchWordRulesAgainstTokens( wsCollapsedW, true );
    if ( @wHit2 != null ) return @wHit2;

    uint ruleCount = g_wfModSlurRules.length();
    for ( uint s = 0; s < singleRunW.length(); s++ )
    {
        for ( uint r = 0; r < ruleCount; r++ )
        {
            WfModSlurRule @rule = @g_wfModSlurRules[r];
            if ( !rule.isWordMode || rule.normalizedTerm.empty() ) continue;
            String[] ruleTokens;
            WF_Mod_TokenizeAlnum( rule.normalizedTerm, ruleTokens );
            if ( ruleTokens.length() == 1 )
            {
                if ( WF_Mod_MatchesTokenWildcard( singleRunW[s], ruleTokens[0] ) )
                    return @rule;
            }
            else if ( ruleTokens.length() > 1 )
            {
                String joinedRule = "";
                for ( uint k = 0; k < ruleTokens.length(); k++ ) joinedRule += ruleTokens[k];
                if ( WF_Mod_MatchesTokenWildcard( singleRunW[s], joinedRule ) )
                    return @rule;
            }
        }
    }

    // 2. Substring rules with wildcards
    String longCollapsed = "";
    for ( uint i = 0; i < uwCount; i++ )
    {
        if ( !WF_Mod_IsAllStars( unmaskedW[i] ) )
            longCollapsed += unmaskedW[i];
    }

    for ( uint r = 0; r < ruleCount; r++ )
    {
        WfModSlurRule @rule = @g_wfModSlurRules[r];
        if ( rule.isWordMode || rule.normalizedTerm.empty() )
            continue;
        String norm = rule.normalizedTerm;

        for ( uint i = 0; i < uwCount; i++ )
        {
            if ( WF_Mod_ContainsByte( unmaskedW[i], 42 ) )
            {
                if ( WF_Mod_MatchesTokenWildcard( unmaskedW[i], norm ) || WF_Mod_ContainsSubstringWildcard( unmaskedW[i], norm ) )
                    return @rule;
            }
        }
        for ( uint i = 0; i < wsCollapsedW.length(); i++ )
        {
            if ( WF_Mod_ContainsByte( wsCollapsedW[i], 42 ) )
            {
                if ( WF_Mod_MatchesTokenWildcard( wsCollapsedW[i], norm ) || WF_Mod_ContainsSubstringWildcard( wsCollapsedW[i], norm ) )
                    return @rule;
            }
        }
        for ( uint i = 0; i < singleRunW.length(); i++ )
        {
            if ( WF_Mod_MatchesTokenWildcard( singleRunW[i], norm ) || WF_Mod_ContainsSubstringWildcard( singleRunW[i], norm ) )
                return @rule;
        }
        if ( norm.len() >= 8 && WF_Mod_ContainsByte( longCollapsed, 42 ) )
        {
            if ( WF_Mod_ContainsSubstringWildcard( longCollapsed, norm ) )
                return @rule;
        }
    }

    return null;
}

String WF_Mod_MaskAllowlistedCasePreserving( const String &in caseBase )
{
    String[] fullTokens;
    WF_Mod_TokenizeAlnum( caseBase.tolower(), fullTokens );
    if ( fullTokens.length() == 0 )
        return "";

    String fullJoined = "";
    String fullCollapsed = "";
    for ( uint i = 0; i < fullTokens.length(); i++ )
    {
        if ( i > 0 ) fullJoined += " ";
        fullJoined += fullTokens[i];
        fullCollapsed += fullTokens[i];
    }
    if ( WF_Mod_IsAllowlisted( fullJoined ) || WF_Mod_IsAllowlisted( fullCollapsed ) )
        return "";

    uint[] wordStarts;
    uint[] wordEnds;
    String[] wordLowers;
    uint length = caseBase.len();
    uint i = 0;
    while ( i < length )
    {
        uint8 ch = caseBase[i];
        bool isAlnum = ( ch >= 65 && ch <= 90 ) || ( ch >= 97 && ch <= 122 ) || ( ch >= 48 && ch <= 57 );
        if ( !isAlnum )
        {
            i++;
            continue;
        }
        uint start = i;
        while ( i < length )
        {
            uint8 c2 = caseBase[i];
            if ( ( c2 >= 65 && c2 <= 90 ) || ( c2 >= 97 && c2 <= 122 ) || ( c2 >= 48 && c2 <= 57 ) )
                i++;
            else
                break;
        }
        uint pos = wordStarts.length();
        wordStarts.resize( pos + 1 );
        wordEnds.resize( pos + 1 );
        wordLowers.resize( pos + 1 );
        wordStarts[pos] = start;
        wordEnds[pos] = i;
        wordLowers[pos] = caseBase.substr( start, i - start ).tolower();
    }

    uint wCount = wordStarts.length();
    if ( wCount == 0 )
        return caseBase;

    bool[] masked( wCount );
    for ( uint m = 0; m < wCount; m++ ) masked[m] = false;

    uint wi = 0;
    while ( wi < wCount )
    {
        uint matchedLen = 0;
        if ( g_wfModMaxAllowWords > 1 )
        {
            uint rem = wCount - wi;
            uint limit = ( g_wfModMaxAllowWords < rem ) ? g_wfModMaxAllowWords : rem;
            for ( uint spanLen = limit; spanLen >= 2; spanLen-- )
            {
                String spanJoined = "";
                String spanCollapsed = "";
                for ( uint k = 0; k < spanLen; k++ )
                {
                    if ( k > 0 ) spanJoined += " ";
                    spanJoined += wordLowers[wi + k];
                    spanCollapsed += wordLowers[wi + k];
                }
                if ( WF_Mod_IsAllowlisted( spanJoined ) || WF_Mod_IsAllowlisted( spanCollapsed ) )
                {
                    matchedLen = spanLen;
                    break;
                }
            }
        }
        if ( matchedLen > 0 )
        {
            for ( uint k = 0; k < matchedLen; k++ ) masked[wi + k] = true;
            wi += matchedLen;
            continue;
        }
        if ( WF_Mod_IsAllowlisted( wordLowers[wi] ) )
            masked[wi] = true;
        wi += 1;
    }

    String outStr = "";
    uint cursor = 0;
    for ( uint m = 0; m < wCount; m++ )
    {
        if ( !masked[m] ) continue;
        if ( wordStarts[m] > cursor )
            outStr += caseBase.substr( cursor, wordStarts[m] - cursor );
        outStr += " ";
        cursor = wordEnds[m];
    }
    if ( cursor < length )
        outStr += caseBase.substr( cursor, length - cursor );
    return outStr;
}

WfModSlurRule @WF_Mod_MatchSlur( const String &in rawText )
{
    if ( rawText.empty() || g_wfModSlurRules.length() == 0 )
        return null;

    String stripped = WF_Mod_StripColors( rawText );
    bool hasRlo = false;
    String caseFolded = WF_Mod_FoldUtf8CasePreserving( stripped, hasRlo );
    String caseBase = WF_Mod_NormalizeCensorSymbols( caseFolded );
    String base = caseBase.tolower();

    String v1 = WF_Mod_FoldLeet( base, "i", "i", "l", false );
    WfModSlurRule @hit = @WF_Mod_EvaluateVariant( v1 );
    if ( @hit != null )
        return @hit;

    String v2 = WF_Mod_FoldLeet( base, "l", "i", "l", false );
    if ( v2 != v1 )
    {
        @hit = @WF_Mod_EvaluateVariant( v2 );
        if ( @hit != null )
            return @hit;
    }

    String v3 = WF_Mod_FoldLeet( base, "i", "i", "i", false );
    if ( v3 != v1 && v3 != v2 )
    {
        @hit = @WF_Mod_EvaluateVariant( v3 );
        if ( @hit != null )
            return @hit;
    }

    String v4 = WF_Mod_FoldLeet( base, "l", "l", "l", false );
    if ( v4 != v1 && v4 != v2 && v4 != v3 )
    {
        @hit = @WF_Mod_EvaluateVariant( v4 );
        if ( @hit != null )
            return @hit;
    }

    // Surviving caret '^' -> 'a' (evaluated after primary passes)
    if ( WF_Mod_ContainsByte( base, 94 ) )
    {
        String vc1 = WF_Mod_FoldLeet( base, "i", "i", "l", true );
        @hit = @WF_Mod_EvaluateVariant( vc1 );
        if ( @hit != null )
            return @hit;

        String vc2 = WF_Mod_FoldLeet( base, "l", "i", "l", true );
        if ( vc2 != vc1 )
        {
            @hit = @WF_Mod_EvaluateVariant( vc2 );
            if ( @hit != null )
                return @hit;
        }
    }

    // Visual I / l confusable passes (pre-lowercase, with allowlisted base words masked)
    String confusableBase = "";
    if ( WF_Mod_ContainsByte( caseBase, 108 ) || WF_Mod_ContainsByte( caseBase, 73 ) )
        confusableBase = WF_Mod_MaskAllowlistedCasePreserving( caseBase );

    if ( WF_Mod_ContainsByte( confusableBase, 108 ) ) // lowercase 'l'
    {
        String lToI = WF_Mod_ReplaceByte( confusableBase, 108, "i" ).tolower();
        String vl1 = WF_Mod_FoldLeet( lToI, "i", "i", "l", false );
        @hit = @WF_Mod_EvaluateVariant( vl1 );
        if ( @hit != null )
            return @hit;

        String vl2 = WF_Mod_FoldLeet( lToI, "i", "i", "i", false );
        if ( vl2 != vl1 )
        {
            @hit = @WF_Mod_EvaluateVariant( vl2 );
            if ( @hit != null )
                return @hit;
        }
    }
    if ( WF_Mod_ContainsByte( confusableBase, 73 ) ) // uppercase 'I'
    {
        String iToL = WF_Mod_ReplaceByte( confusableBase, 73, "l" ).tolower();
        String vi1 = WF_Mod_FoldLeet( iToL, "i", "i", "l", false );
        @hit = @WF_Mod_EvaluateVariant( vi1 );
        if ( @hit != null )
            return @hit;

        String vi2 = WF_Mod_FoldLeet( iToL, "l", "i", "l", false );
        if ( vi2 != vi1 )
        {
            @hit = @WF_Mod_EvaluateVariant( vi2 );
            if ( @hit != null )
                return @hit;
        }
    }

    // Bidi Right-to-Left Override (\u202E) reversal check
    if ( hasRlo )
    {
        String revBase = WF_Mod_ReverseAsciiString( caseBase ).tolower();
        String vr1 = WF_Mod_FoldLeet( revBase, "i", "i", "l", false );
        @hit = @WF_Mod_EvaluateVariant( vr1 );
        if ( @hit != null )
            return @hit;

        String vr2 = WF_Mod_FoldLeet( revBase, "l", "i", "l", false );
        if ( vr2 != vr1 )
        {
            @hit = @WF_Mod_EvaluateVariant( vr2 );
            if ( @hit != null )
                return @hit;
        }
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

String WF_Mod_TruncateUtf8Bytes( const String &in s, uint maxBytes )
{
    uint length = s.len();
    if ( length <= maxBytes )
        return s;

    uint i = 0;
    uint safeEnd = 0;
    while ( i < length && i < maxBytes )
    {
        uint8 b0 = s[i];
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
            break; // Stray continuation or invalid lead byte

        if ( i + seqLen > maxBytes || i + seqLen > length )
            break;

        bool validSeq = true;
        for ( uint k = 1; k < seqLen; k++ )
        {
            if ( ( s[i + k] & 0xC0 ) != 0x80 )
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
    return s.substr( 0, safeEnd );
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
    String safeRawName = WF_Mod_TruncateUtf8Bytes( playerNameRaw, 128 );
    if ( safeRawName.empty() )
        safeRawName = "Player";
    cleanName = WF_Mod_TruncateUtf8Bytes( cleanName, 128 );
    if ( cleanName.empty() )
        cleanName = "Player";

    String safeOffending = WF_Mod_TruncateUtf8Bytes( offendingText, 512 );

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
    int64 nowMono = WF_Ranked_GetMonoClockMs();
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

        if ( nowMono - g_wfModLastKickTime[i] < WF_RANKED_MOD_KICK_COOLDOWN_MS )
            continue;

        String steamId = WF_Ranked_ExtractSteamId( @c );
        if ( !steamId.empty() && WF_Mod_IsSteamIdBanned( steamId ) )
        {
            g_wfModLastKickTime[i] = nowMono;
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
                g_wfModLastKickTime[i] = nowMono;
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

    text = WF_Mod_TruncateUtf8Bytes( text, WF_RANKED_CHAT_MAX_BYTES );
    String outStr = "";
    uint length = text.len();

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

    int64 nowMono = WF_Ranked_GetMonoClockMs();
    int64 windowMs = int64( windowSec ) * 1000;
    if ( nowMono - g_wfChatWindowStart[slot] >= windowMs )
    {
        g_wfChatWindowStart[slot] = nowMono;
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

    int64 nowMono = WF_Ranked_GetMonoClockMs();
    int senderSlot = senderEnt.playerNum;
    if ( !client.isBot() )
    {
        String senderSteamId = WF_Ranked_ExtractSteamId( @client );
        if ( !senderSteamId.empty() && WF_Mod_IsSteamIdBanned( senderSteamId ) )
        {
            if ( senderSlot >= 0 && uint( senderSlot ) < g_wfModLastKickTime.length() )
                g_wfModLastKickTime[senderSlot] = nowMono;
            WF_Mod_EmitEvent( "ban_kick", senderSteamId, client.name, cmdString, "", 0, "" );
            G_Print( "[warfork-ranked] Kicking banned SteamID " + senderSteamId + " on " + cmdString + "\n" );
            client.dropClient( "You are banned from Warfork Ranked servers." );
            return true;
        }

        WfModSlurRule @nameMatched = @WF_Mod_MatchSlur( client.name );
        if ( @nameMatched != null )
        {
            if ( senderSlot >= 0 && uint( senderSlot ) < g_wfModLastKickTime.length() )
            {
                g_wfModLastKickTime[senderSlot] = nowMono;
                g_wfModLastCheckedName[senderSlot] = client.name;
            }
            WF_Mod_EmitEvent( "slur_name_kick", senderSteamId, client.name, "name", client.name, nameMatched.id, nameMatched.normalizedTerm );
            G_Print( "[warfork-ranked] Kicked client slot " + senderSlot + " for prohibited language in player name on " + cmdString + " (rule #" + nameMatched.id + ")\n" );
            G_PrintMsg( null, "^5[Warfork Ranked]^7 A player was kicked for prohibited language\n" );
            client.dropClient( "Kicked: Prohibited language in player name." );
            return true;
        }
    }

    String text = WF_Mod_SanitizeChatText( argsString );
    if ( text.empty() )
        return true;

    // 1. Check slur BEFORE flood/mute so prohibited language is always caught and suppressed
    WfModSlurRule @matched = @WF_Mod_MatchSlur( text );
    if ( @matched != null )
    {
        int slot = senderEnt.playerNum;
        if ( slot >= 0 && uint( slot ) < g_wfModLastKickTime.length() )
            g_wfModLastKickTime[slot] = nowMono;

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
    int64 nowMono = WF_Ranked_GetMonoClockMs();
    if ( nowMono - g_wfLastModReloadTime >= int64( WF_RANKED_MOD_RELOAD_MS ) )
    {
        g_wfLastModReloadTime = nowMono;
        WF_Ranked_ReloadModerationIfChanged( false );
    }

    if ( nowMono - g_wfLastModEnforceTime >= int64( WF_RANKED_MOD_ENFORCE_MS ) )
    {
        g_wfLastModEnforceTime = nowMono;
        WF_Ranked_Moderation_EnforceClients();
    }
}
