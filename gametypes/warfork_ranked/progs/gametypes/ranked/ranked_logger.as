/*
Warfork Ranked — Server-Side Match Logger (AngelScript)
License: MIT

Isolated match-tracking and JSON serialization module for Warfork 1v1 Duel.
Loaded alongside `duel_ranked.as` via `duel_ranked.gt`. Emits schemaVersion 1 JSON files into:
    matchlogs/{unix_ts}_duel_{map}_{rand}.json
matching `@warfork-ranked/shared`'s `matchLogSchema` verbatim.
*/

const int WF_RANKED_SCHEMA_VERSION = 1;
const int WF_RANKED_WEAP_COUNT = 8;
const uint WF_RANKED_SNAPSHOT_INTERVAL_MS = 1000;
const int WF_RANKED_REQUIRED_TIMELIMIT_MIN = 10;
const int WF_RANKED_REQUIRED_TIMELIMIT_SEC = 600;
const int64 WF_RANKED_TIMELIMIT_CHECK_MS = 500;
const int64 WF_RANKED_TIMELIMIT_EMPTY_RESET_MS = 60000;
const String WF_RANKED_DUEL_ITEMS_CFG = "configs/server/ranked_duel_items.cfg";

class WfRankedPlayerSlot
{
    bool active;
    int teamIndex;
    int clientNum;
    String steamId;
    bool steamIdTampered;
    String rawName;
    bool isBot;
    int score;
    int frags;
    int deaths;
    int suicides;
    int damageGiven;
    int damageTaken;
    int healthTaken;
    int armorTaken;

    int megaHealth;
    int redArmor;
    int yellowArmor;
    int greenArmor;
    int armorShards;

    int[] weapShots;
    int[] weapHits;
    int[] weapDamage;

    int midairKills;
    int gunbladeMeleeKills;
    int telefrags;
    int maxDeficit;
    bool buzzerBeater;
    bool firstBlood;
    int currentKillstreak;
    int maxKillstreak;
    int speedKills;
    int maxKillSpeed;
    int lowHpKills;
    int regulationDamageDiff;

    int lastDmgMod;
    int64 lastDmgTime;
    int64 lastAirAwardTime;

    WfRankedPlayerSlot()
    {
        this.weapShots.resize( WF_RANKED_WEAP_COUNT );
        this.weapHits.resize( WF_RANKED_WEAP_COUNT );
        this.weapDamage.resize( WF_RANKED_WEAP_COUNT );
        this.reset( 0 );
    }

    void reset( int idx )
    {
        this.active = false;
        this.teamIndex = idx;
        this.clientNum = 0;
        this.steamId = "";
        this.steamIdTampered = false;
        this.rawName = "";
        this.isBot = false;
        this.score = 0;
        this.frags = 0;
        this.deaths = 0;
        this.suicides = 0;
        this.damageGiven = 0;
        this.damageTaken = 0;
        this.healthTaken = 0;
        this.armorTaken = 0;

        this.megaHealth = 0;
        this.redArmor = 0;
        this.yellowArmor = 0;
        this.greenArmor = 0;
        this.armorShards = 0;

        for ( int i = 0; i < WF_RANKED_WEAP_COUNT; i++ )
        {
            this.weapShots[i] = 0;
            this.weapHits[i] = 0;
            this.weapDamage[i] = 0;
        }

        this.midairKills = 0;
        this.gunbladeMeleeKills = 0;
        this.telefrags = 0;
        this.maxDeficit = 0;
        this.buzzerBeater = false;
        this.firstBlood = false;
        this.currentKillstreak = 0;
        this.maxKillstreak = 0;
        this.speedKills = 0;
        this.maxKillSpeed = 0;
        this.lowHpKills = 0;
        this.regulationDamageDiff = -1;

        this.lastDmgMod = -1;
        this.lastDmgTime = -1;
        this.lastAirAwardTime = -1;
    }
}

WfRankedPlayerSlot g_wfRankedTeam0;
WfRankedPlayerSlot g_wfRankedTeam1;

bool g_wfRankedMatchActive = false;
bool g_wfRankedMatchWritten = false;
int64 g_wfRankedStartUnix = 0;
int64 g_wfRankedStartLevelTime = 0;
int64 g_wfRankedLastSnapshotTime = 0;
bool g_wfRankedForfeit = false;
int g_wfRankedForfeitWinnerTeam = -1;
bool g_wfRankedDuelItemsRestored = false;
bool g_wfRankedFirstBloodAwarded = false;
bool g_wfRankedOvertimeCaptured = false;
int g_wfRankedLastSeenTimelimit = WF_RANKED_REQUIRED_TIMELIMIT_MIN;
bool g_wfRankedMatchHadNonStandardTimelimit = false;
int64 g_wfRankedLastTimelimitCheckTime = 0;
int64 g_wfRankedTimelimitEmptySinceTime = -1;

// Authoritative match clock tracking.
//
// The engine ends PLAYTIME when game.serverTime >= GAMELONG_MATCHSTART +
// GAMELONG_MATCHDURATION, but `levelTime` (level.time) is advanced by the
// per-frame module time, and SV_RunGameFrame discards any backlog beyond one
// frame when the server hitches. levelTime therefore drifts slightly behind the
// server clock, so a full 10:00 match could measure 599.9s and be truncated to
// 599. We instead measure play time with match.startTime() (GAMELONG_MATCHSTART),
// which the engine shifts forward during timeouts and resets to the current
// serverTime on every state launch / overtime extension.
bool g_wfRankedClockValid = false;
uint g_wfRankedClockSegmentStart = 0;   // pause-adjusted match.startTime() of the current play segment
int64 g_wfRankedClockAccumMs = 0;       // play time of completed segments (regulation before overtime)
int64 g_wfRankedPausedAccumMs = 0;      // cumulative timeout pause shifts in serverTime during PLAYTIME
int64 g_wfRankedSegmentLevelStart = 0;  // levelTime at the start of the current play segment
bool g_wfRankedEndServerTimeValid = false;
uint g_wfRankedEndServerTime = 0;       // serverTime when POSTMATCH was launched

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------

int WF_Ranked_MaxInt( int a, int b )
{
    return a > b ? a : b;
}

String WF_Ranked_HexDigit( int nibble )
{
    const String HEX = "0123456789abcdef";
    int idx = nibble & 15;
    return HEX.substr( idx, 1 );
}

String WF_Ranked_Pad2( int value )
{
    if ( value < 0 )
        value = 0;
    if ( value < 10 )
        return "0" + value;
    return "" + value;
}

String WF_Ranked_Pad4( int value )
{
    if ( value < 0 )
        value = 0;
    if ( value < 10 )
        return "000" + value;
    if ( value < 100 )
        return "00" + value;
    if ( value < 1000 )
        return "0" + value;
    return "" + value;
}

// Converts Unix epoch seconds (UTC) into strict ISO-8601 UTC format:
// YYYY-MM-DDTHH:MM:SSZ using Howard Hinnant's civil_from_days algorithm.
String WF_Ranked_FormatIsoUtc( int64 unixSeconds )
{
    if ( unixSeconds < 0 )
        unixSeconds = 0;

    int64 days = unixSeconds / 86400;
    int64 rem = unixSeconds % 86400;
    int hour = int( rem / 3600 );
    rem = rem % 3600;
    int minute = int( rem / 60 );
    int second = int( rem % 60 );

    int64 z = days + 719468;
    int64 era = ( z >= 0 ? z : z - 146096 ) / 146097;
    int64 doe = z - era * 146097;
    int64 yoe = ( doe - doe / 1460 + doe / 36524 - doe / 146096 ) / 365;
    int64 y = yoe + era * 400;
    int64 doy = doe - ( 365 * yoe + yoe / 4 - yoe / 100 );
    int64 mp = ( 5 * doy + 2 ) / 153;
    int day = int( doy - ( 153 * mp + 2 ) / 5 + 1 );
    int month = int( mp + ( mp < 10 ? 3 : -9 ) );
    int year = int( y + ( month <= 2 ? 1 : 0 ) );

    return WF_Ranked_Pad4( year ) + "-" + WF_Ranked_Pad2( month ) + "-" + WF_Ranked_Pad2( day )
        + "T" + WF_Ranked_Pad2( hour ) + ":" + WF_Ranked_Pad2( minute ) + ":" + WF_Ranked_Pad2( second ) + "Z";
}

// Strict JSON string escaping for arbitrary Warfork strings (including ^0-^9
// color codes, quotes, backslashes, and ASCII control characters).
String WF_Ranked_JsonEscape( const String &in input )
{
    String jsonOut = "";
    uint length = input.len();

    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = input[i];

        if ( ch == 34 ) // '"'
        {
            jsonOut += "\\\"";
        }
        else if ( ch == 92 ) // '\'
        {
            jsonOut += "\\\\";
        }
        else if ( ch == 8 ) // '\b'
        {
            jsonOut += "\\b";
        }
        else if ( ch == 12 ) // '\f'
        {
            jsonOut += "\\f";
        }
        else if ( ch == 10 ) // '\n'
        {
            jsonOut += "\\n";
        }
        else if ( ch == 13 ) // '\r'
        {
            jsonOut += "\\r";
        }
        else if ( ch == 9 ) // '\t'
        {
            jsonOut += "\\t";
        }
        else if ( ch < 32 )
        {
            jsonOut += "\\u00" + WF_Ranked_HexDigit( int( ch >> 4 ) ) + WF_Ranked_HexDigit( int( ch & 15 ) );
        }
        else if ( ch == 127 )
        {
            jsonOut += "?";
        }
        else if ( ch < 128 )
        {
            jsonOut += input.substr( i, 1 );
        }
        else
        {
            // S9-07: Validate multi-byte UTF-8 sequences so invalid high bytes never
            // stall JSON parsing in the sidecar/worker.
            bool validUtf8 = false;
            uint seqLen = 1;
            if ( ch >= 0xC2 && ch <= 0xDF && i + 1 < length )
            {
                uint8 b1 = input[i + 1];
                if ( ( b1 & 0xC0 ) == 0x80 )
                {
                    validUtf8 = true;
                    seqLen = 2;
                }
            }
            else if ( ch >= 0xE0 && ch <= 0xEF && i + 2 < length )
            {
                uint8 b1 = input[i + 1];
                uint8 b2 = input[i + 2];
                if ( ( b1 & 0xC0 ) == 0x80 && ( b2 & 0xC0 ) == 0x80 )
                {
                    bool overlong = ( ch == 0xE0 && b1 < 0xA0 );
                    bool surrogate = ( ch == 0xED && b1 >= 0xA0 );
                    if ( !overlong && !surrogate )
                    {
                        validUtf8 = true;
                        seqLen = 3;
                    }
                }
            }
            else if ( ch >= 0xF0 && ch <= 0xF4 && i + 3 < length )
            {
                uint8 b1 = input[i + 1];
                uint8 b2 = input[i + 2];
                uint8 b3 = input[i + 3];
                if ( ( b1 & 0xC0 ) == 0x80 && ( b2 & 0xC0 ) == 0x80 && ( b3 & 0xC0 ) == 0x80 )
                {
                    bool overlong = ( ch == 0xF0 && b1 < 0x90 );
                    bool tooHigh = ( ch == 0xF4 && b1 >= 0x90 );
                    if ( !overlong && !tooHigh )
                    {
                        validUtf8 = true;
                        seqLen = 4;
                    }
                }
            }

            if ( validUtf8 )
            {
                jsonOut += input.substr( i, seqLen );
                i += seqLen - 1;
            }
            else
            {
                jsonOut += "?";
            }
        }
    }

    return jsonOut;
}

String WF_Ranked_JsonString( const String &in input )
{
    return "\"" + WF_Ranked_JsonEscape( input ) + "\"";
}

String WF_Ranked_JsonNullableString( const String &in input )
{
    if ( input.empty() )
        return "null";
    return WF_Ranked_JsonString( input );
}

String WF_Ranked_SanitizeFileToken( const String &in input )
{
    String lower = input.tolower();
    String jsonOut = "";
    uint length = lower.len();

    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = lower[i];
        bool isDigit = ( ch >= 48 && ch <= 57 );
        bool isLower = ( ch >= 97 && ch <= 122 );
        bool isSafePunct = ( ch == 45 || ch == 95 ); // '-' or '_'

        if ( isDigit || isLower || isSafePunct )
            jsonOut += lower.substr( i, 1 );
        else
            jsonOut += "_";
    }

    if ( jsonOut.empty() )
        return "unknown";
    return jsonOut;
}

String WF_Ranked_TruncateUtf8( const String &in input, uint maxBytes )
{
    if ( input.len() <= maxBytes )
        return input;

    uint cut = maxBytes;
    while ( cut > 0 && ( input[cut] & 0xC0 ) == 0x80 )
        cut--;
    return input.substr( 0, cut );
}

// Advances across one `\n`-delimited non-empty line in strictly O(lineLen) time
// using direct byte indexing (avoiding Qfusion's `String::locate(substr, skip)`,
// whose second argument is an occurrence skip count from byte 0).
bool WF_Ranked_NextLine( const String &in text, uint startPos, uint &out nextPos, String &out line )
{
    uint totalLen = text.len();
    uint cursor = startPos;
    while ( cursor < totalLen )
    {
        uint nl = cursor;
        while ( nl < totalLen && text[nl] != 10 ) // '\n'
            nl++;

        uint lineLen = nl - cursor;
        if ( lineLen > 0 && text[cursor + lineLen - 1] == 13 ) // '\r'
            lineLen--;

        uint afterNl = ( nl < totalLen ) ? ( nl + 1 ) : totalLen;
        if ( lineLen == 0 )
        {
            cursor = afterNl;
            continue;
        }

        line = text.substr( cursor, lineLen );
        nextPos = afterNl;
        return true;
    }

    line = "";
    nextPos = totalLen;
    return false;
}

// Parses a decimal integer into a signed 64-bit `int64` (avoiding 32-bit Y2038
// overflow in `String::toInt()`). Returns -1 on empty, non-decimal, or overflowed input.
int64 WF_Ranked_ParseInt64( const String &in s )
{
    uint length = s.len();
    if ( length == 0 )
        return -1;

    bool negative = false;
    uint idx = 0;
    if ( s[0] == 45 ) // '-'
    {
        negative = true;
        idx = 1;
    }
    else if ( s[0] == 43 ) // '+'
    {
        idx = 1;
    }

    if ( idx >= length )
        return -1;

    int64 maxDiv10 = int64( 1000000000 ) * int64( 922337203 ) + int64( 685477580 ); // INT64_MAX / 10
    int64 result = 0;
    for ( uint i = idx; i < length; i++ )
    {
        uint8 ch = s[i];
        if ( ch < 48 || ch > 57 )
            return -1;
        int64 digit = int64( ch - 48 );
        if ( result > maxDiv10 || ( result == maxDiv10 && digit > 7 ) )
            return -1;
        result = result * 10 + digit;
    }

    return negative ? -result : result;
}

String WF_Ranked_RandomHex12()
{
    String jsonOut = "";
    for ( int i = 0; i < 12; i++ )
    {
        int mixed = ( rand() ^ int( ( levelTime >> ( i & 7 ) ) + localTime + i * 31 ) ) & 15;
        jsonOut += WF_Ranked_HexDigit( mixed );
    }
    return jsonOut;
}

String WF_Ranked_RandomHex6()
{
    return WF_Ranked_RandomHex12().substr( 0, 6 );
}

String WF_Ranked_GetServerSlug()
{
    Cvar slugCvar( "wf_ranked_server_slug", "eu-duel-1", 0 );
    String slug = slugCvar.string.getToken( 0 );
    if ( slug.empty() )
        return "eu-duel-1";
    return slug;
}

String WF_Ranked_GetMapName()
{
    Cvar mapCvar( "mapname", "unknown", 0 );
    String map = mapCvar.string.getToken( 0 ).tolower();
    if ( map.empty() )
        return "unknown";
    return map;
}

int WF_Ranked_GetTimeLimitMinutes()
{
    Cvar tlCvar( "g_timelimit", "10", 0 );
    return tlCvar.integer;
}

int WF_Ranked_GetTimeLimitSeconds()
{
    int tlMin = WF_Ranked_GetTimeLimitMinutes();
    if ( tlMin > 0 )
        return tlMin * 60;
    return 0;
}

void WF_Ranked_CheckTimelimit()
{
    int64 nowMono = WF_Ranked_GetMonoClockMs();
    if ( nowMono - g_wfRankedLastTimelimitCheckTime < WF_RANKED_TIMELIMIT_CHECK_MS )
        return;
    g_wfRankedLastTimelimitCheckTime = nowMono;

    int curTl = WF_Ranked_GetTimeLimitMinutes();
    if ( curTl != g_wfRankedLastSeenTimelimit )
    {
        g_wfRankedLastSeenTimelimit = curTl;
        if ( curTl != WF_RANKED_REQUIRED_TIMELIMIT_MIN )
        {
            if ( g_wfRankedMatchActive && match.getState() == MATCH_STATE_PLAYTIME )
                g_wfRankedMatchHadNonStandardTimelimit = true;

            WF_Ranked_PrintChunked( null,
                "^1[Warfork Ranked]^7 Timelimit changed to ^3" + curTl + " min^7. Only ^210-minute^7 duels are tracked — matches will NOT be tracked, rated, or eligible for achievements until timelimit is set back to 10.\n" );
        }
        else
        {
            if ( g_wfRankedMatchActive && match.getState() == MATCH_STATE_PLAYTIME && g_wfRankedMatchHadNonStandardTimelimit )
            {
                WF_Ranked_PrintChunked( null,
                    "^3[Warfork Ranked]^7 Timelimit restored to ^210 min^7. The current match was already modified and will NOT be tracked; the next match will be tracked and rated.\n" );
            }
            else
            {
                WF_Ranked_PrintChunked( null,
                    "^2[Warfork Ranked]^7 Timelimit restored to ^210 min^7 — matches are tracked, rated, and eligible for achievements again.\n" );
            }
        }
    }

    if ( curTl == WF_RANKED_REQUIRED_TIMELIMIT_MIN )
    {
        g_wfRankedTimelimitEmptySinceTime = -1;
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
        if ( g_wfRankedTimelimitEmptySinceTime < 0 )
        {
            g_wfRankedTimelimitEmptySinceTime = nowMono;
        }
        else if ( nowMono - g_wfRankedTimelimitEmptySinceTime >= WF_RANKED_TIMELIMIT_EMPTY_RESET_MS )
        {
            g_wfRankedTimelimitEmptySinceTime = -1;
            Cvar tlCvar( "g_timelimit", "10", 0 );
            tlCvar.set( "" + WF_RANKED_REQUIRED_TIMELIMIT_MIN );
            g_wfRankedLastSeenTimelimit = WF_RANKED_REQUIRED_TIMELIMIT_MIN;
            G_Print( "[warfork-ranked] Server empty for 60s; resetting g_timelimit to 10.\n" );
        }
    }
    else
    {
        g_wfRankedTimelimitEmptySinceTime = -1;
    }
}

// Validates that a candidate SteamID64 is strictly 17 ASCII decimal digits
// within the individual public SteamID64 range (76561197960265729..76561202255233023).
bool WF_Ranked_IsValidSteamId64( const String &in candidate )
{
    if ( candidate.len() != 17 )
        return false;

    for ( uint i = 0; i < 17; i++ )
    {
        uint8 ch = candidate[i];
        if ( ch < 48 || ch > 57 )
            return false;
    }

    int64 parsed = WF_Ranked_ParseInt64( candidate );
    int64 minId = int64( 76561197 ) * int64( 1000000000 ) + int64( 960265729 );
    int64 maxId = int64( 76561202 ) * int64( 1000000000 ) + int64( 255233023 );
    return parsed >= minId && parsed <= maxId;
}

bool WF_Ranked_IsSteamAuthEnabled()
{
    Cvar authCvar( "sv_useSteamAuth", "0", 0 );
    return authCvar.integer != 0;
}

String WF_Ranked_GetSteamIdKey()
{
    Cvar keyCvar( "wf_ranked_steamid_key", "steam_id", 0 );
    String key = keyCvar.string.getToken( 0 );
    if ( key.empty() )
        return "steam_id";
    return key;
}

// Extracts the player's 17-digit SteamID64, returning "" (serialized as JSON null)
// for bots, when sv_useSteamAuth is disabled, or when the authoritative server key
// does not contain a valid SteamID64.
//
// MANDATORY LIVE SERVER VERIFICATION (`sv_useSteamAuth 1`):
// Verify that clients cannot overwrite the `wf_ranked_steamid_key` userinfo key via
// `setu <key> 76561198000000099` before enabling ranked matches in production.
String WF_Ranked_ExtractSteamId( Client @client )
{
    if ( @client == null || client.isBot() )
        return "";

    if ( !WF_Ranked_IsSteamAuthEnabled() )
        return "";

    String key = WF_Ranked_GetSteamIdKey();
    String candidate = client.getUserInfoKey( key );

    if ( WF_Ranked_IsValidSteamId64( candidate ) )
        return candidate;

    return "";
}

int WF_Ranked_WeaponTagForIndex( int idx )
{
    switch ( idx )
    {
    case 0: return WEAP_GUNBLADE;
    case 1: return WEAP_MACHINEGUN;
    case 2: return WEAP_RIOTGUN;
    case 3: return WEAP_GRENADELAUNCHER;
    case 4: return WEAP_ROCKETLAUNCHER;
    case 5: return WEAP_PLASMAGUN;
    case 6: return WEAP_LASERGUN;
    case 7: return WEAP_ELECTROBOLT;
    default: return WEAP_GUNBLADE;
    }
}

String WF_Ranked_WeaponKeyForIndex( int idx )
{
    switch ( idx )
    {
    case 0: return "gb";
    case 1: return "mg";
    case 2: return "rg";
    case 3: return "gl";
    case 4: return "rl";
    case 5: return "pg";
    case 6: return "lg";
    case 7: return "eb";
    default: return "gb";
    }
}

WfRankedPlayerSlot @WF_Ranked_GetSlotForTeam( int gameTeam )
{
    if ( gameTeam == TEAM_ALPHA )
        return @g_wfRankedTeam0;
    if ( gameTeam == TEAM_BETA )
        return @g_wfRankedTeam1;
    return null;
}

WfRankedPlayerSlot @WF_Ranked_GetSlotForClient( Client @client )
{
    if ( @client == null )
        return null;

    Entity @ent = @client.getEnt();
    if ( @ent != null )
    {
        WfRankedPlayerSlot @byTeam = @WF_Ranked_GetSlotForTeam( ent.team );
        if ( @byTeam != null )
            return @byTeam;
    }

    int cnum = ( @ent != null ) ? ent.playerNum : -1;
    if ( cnum >= 0 )
    {
        if ( g_wfRankedTeam0.active && g_wfRankedTeam0.clientNum == cnum )
            return @g_wfRankedTeam0;
        if ( g_wfRankedTeam1.active && g_wfRankedTeam1.clientNum == cnum )
            return @g_wfRankedTeam1;
    }

    return null;
}

void WF_Ranked_CaptureSlotFromEntity( WfRankedPlayerSlot @slot, Entity @ent )
{
    if ( @slot == null || @ent == null || @ent.client == null )
        return;

    Client @client = @ent.client;
    int nextClientNum = WF_Ranked_MaxInt( 0, ent.playerNum );
    bool sameClient = ( slot.active && slot.clientNum == nextClientNum );
    if ( !sameClient )
    {
        slot.steamId = "";
        slot.steamIdTampered = false;
    }

    slot.active = true;
    slot.clientNum = nextClientNum;
    slot.isBot = client.isBot();

    if ( slot.isBot )
    {
        slot.steamId = "";
        slot.steamIdTampered = false;
    }
    else if ( !slot.steamIdTampered )
    {
        String extractedSteamId = WF_Ranked_ExtractSteamId( @client );
        if ( !extractedSteamId.empty() )
        {
            if ( !slot.steamId.empty() && slot.steamId != extractedSteamId )
            {
                slot.steamId = "";
                slot.steamIdTampered = true;
                G_Print( "[warfork-ranked] SECURITY WARNING: SteamID changed mid-match for clientNum="
                    + slot.clientNum + "; marking slot unverified.\n" );
            }
            else if ( slot.steamId.empty() )
            {
                slot.steamId = extractedSteamId;
            }
        }
    }

    String name = WF_Ranked_TruncateUtf8( client.name, 128 );
    if ( name.empty() )
        name = "Player" + slot.clientNum;
    slot.rawName = name;

    int nextScore = client.stats.score;
    int nextFrags = client.stats.frags;
    int nextDeaths = WF_Ranked_MaxInt( 0, client.stats.deaths );
    int nextSuicides = WF_Ranked_MaxInt( 0, client.stats.suicides );
    int nextDamageGiven = WF_Ranked_MaxInt( 0, client.stats.totalDamageGiven );
    int nextDamageTaken = WF_Ranked_MaxInt( 0, client.stats.totalDamageReceived );
    int nextHealthTaken = WF_Ranked_MaxInt( 0, client.stats.healthTaken );
    int nextArmorTaken = WF_Ranked_MaxInt( 0, client.stats.armorTaken );

    bool hadPriorStats = sameClient && (
        slot.score != 0 || slot.frags != 0 || slot.deaths > 0 || slot.suicides > 0
        || slot.damageGiven > 0 || slot.damageTaken > 0
        || slot.healthTaken > 0 || slot.armorTaken > 0
    );
    bool incomingAllZero = (
        nextScore == 0 && nextFrags == 0 && nextDeaths == 0 && nextSuicides == 0
        && nextDamageGiven == 0 && nextDamageTaken == 0
        && nextHealthTaken == 0 && nextArmorTaken == 0
    );

    if ( g_wfRankedMatchActive && hadPriorStats && incomingAllZero )
        return;

    slot.score = nextScore;
    slot.frags = nextFrags;
    slot.deaths = nextDeaths;
    slot.suicides = nextSuicides;
    slot.damageGiven = nextDamageGiven;
    slot.damageTaken = nextDamageTaken;
    slot.healthTaken = nextHealthTaken;
    slot.armorTaken = nextArmorTaken;

    // In Qfusion/Warfork, Stats::accuracyShots / accuracyHits / accuracyDamage
    // are indexed by ammo tag (AMMO_GUNBLADE..AMMO_TOTAL - 1), NOT weapon tag
    // (WEAP_GUNBLADE..WEAP_ELECTROBOLT). Resolve both strong and weak ammo tags
    // from each weapon's Item definition and sum them for complete weapon stats.
    for ( int i = 0; i < WF_RANKED_WEAP_COUNT; i++ )
    {
        int weapTag = WF_Ranked_WeaponTagForIndex( i );
        int shots = 0;
        int hits = 0;
        int damage = 0;

        Item @weapItem = @G_GetItem( weapTag );
        if ( @weapItem != null )
        {
            if ( weapItem.ammoTag != AMMO_NONE )
            {
                shots += WF_Ranked_MaxInt( 0, client.stats.accuracyShots( weapItem.ammoTag ) );
                hits += WF_Ranked_MaxInt( 0, client.stats.accuracyHits( weapItem.ammoTag ) );
                damage += WF_Ranked_MaxInt( 0, client.stats.accuracyDamage( weapItem.ammoTag ) );
            }
            if ( weapItem.weakAmmoTag != AMMO_NONE && weapItem.weakAmmoTag != weapItem.ammoTag )
            {
                shots += WF_Ranked_MaxInt( 0, client.stats.accuracyShots( weapItem.weakAmmoTag ) );
                hits += WF_Ranked_MaxInt( 0, client.stats.accuracyHits( weapItem.weakAmmoTag ) );
                damage += WF_Ranked_MaxInt( 0, client.stats.accuracyDamage( weapItem.weakAmmoTag ) );
            }
        }

        slot.weapShots[i] = shots;
        slot.weapHits[i] = hits;
        slot.weapDamage[i] = damage;
    }
}

void WF_Ranked_SnapshotActiveTeams()
{
    Team @alpha = @G_GetTeam( TEAM_ALPHA );
    if ( @alpha != null && @alpha.ent( 0 ) != null )
        WF_Ranked_CaptureSlotFromEntity( @g_wfRankedTeam0, @alpha.ent( 0 ) );

    Team @beta = @G_GetTeam( TEAM_BETA );
    if ( @beta != null && @beta.ent( 0 ) != null )
        WF_Ranked_CaptureSlotFromEntity( @g_wfRankedTeam1, @beta.ent( 0 ) );
}

void WF_Ranked_ResetState()
{
    g_wfRankedTeam0.reset( 0 );
    g_wfRankedTeam1.reset( 1 );
    g_wfRankedMatchActive = false;
    g_wfRankedMatchWritten = false;
    g_wfRankedStartUnix = 0;
    g_wfRankedStartLevelTime = 0;
    g_wfRankedLastSnapshotTime = 0;
    g_wfRankedForfeit = false;
    g_wfRankedForfeitWinnerTeam = -1;
    g_wfRankedFirstBloodAwarded = false;
    g_wfRankedOvertimeCaptured = false;
    g_wfRankedMatchHadNonStandardTimelimit = false;
    g_wfRankedClockValid = false;
    g_wfRankedClockSegmentStart = 0;
    g_wfRankedClockAccumMs = 0;
    g_wfRankedPausedAccumMs = 0;
    g_wfRankedSegmentLevelStart = 0;
    g_wfRankedEndServerTimeValid = false;
    g_wfRankedEndServerTime = 0;
    WF_Ranked_Clips_ResetMatch();
}

// Refreshes the pause-adjusted start of the current play segment. Called every
// PLAYTIME think (timeouts shift GAMELONG_MATCHSTART forward each paused frame)
// and right before the gametype evaluates an overtime extension.
void WF_Ranked_TrackPlayClock()
{
    if ( !g_wfRankedMatchActive || !g_wfRankedClockValid || match.getState() != MATCH_STATE_PLAYTIME )
        return;
    uint curStart = match.startTime();
    if ( curStart != g_wfRankedClockSegmentStart )
    {
        uint delta = curStart - g_wfRankedClockSegmentStart; // wrap-safe uint math
        if ( delta < 0x80000000 )
            g_wfRankedPausedAccumMs += int64( delta );
        g_wfRankedClockSegmentStart = curStart;
    }
}

// Called right after match.checkExtendPlayTime() returned true. The engine has
// just reset GAMELONG_MATCHSTART to the current serverTime, so the difference to
// the previous (pause-adjusted) segment start is that segment's exact play time.
void WF_Ranked_OnPlayTimeExtended()
{
    if ( !g_wfRankedMatchActive || !g_wfRankedClockValid )
        return;
    uint newStart = match.startTime();
    uint segmentMs = newStart - g_wfRankedClockSegmentStart; // uint math is wrap-safe
    g_wfRankedClockAccumMs += int64( segmentMs );
    g_wfRankedClockSegmentStart = newStart;
    g_wfRankedSegmentLevelStart = int64( levelTime );
}

// Pause-adjusted elapsed match play time in milliseconds (regulation + overtime).
int64 WF_Ranked_GetElapsedPlayMs()
{
    if ( !g_wfRankedMatchActive )
        return 0;
    if ( g_wfRankedClockValid )
    {
        int64 segMs = int64( levelTime ) - g_wfRankedSegmentLevelStart;
        if ( segMs < 0 )
            segMs = 0;
        return g_wfRankedClockAccumMs + segMs;
    }
    int64 fallbackMs = int64( levelTime ) - g_wfRankedStartLevelTime;
    return fallbackMs > 0 ? fallbackMs : 0;
}

// Demo-clock elapsed time since FIGHT! (includes timeout pauses so clip
// bookmarks stay aligned with svc_frame serverTime in .wfdz22 demos).
int64 WF_Ranked_GetDemoElapsedMs()
{
    WF_Ranked_TrackPlayClock();
    return WF_Ranked_GetElapsedPlayMs() + g_wfRankedPausedAccumMs;
}

// Monotonic millisecond clock that continues advancing during timeouts.
int64 WF_Ranked_GetMonoClockMs()
{
    WF_Ranked_TrackPlayClock();
    return int64( levelTime ) + g_wfRankedPausedAccumMs;
}

// Remaining time on the current regulation/overtime clock in milliseconds, or -1
// when unknown (e.g. sudden death without a duration).
int64 WF_Ranked_GetRemainingPlayMs()
{
    if ( !g_wfRankedClockValid )
        return -1;
    uint segmentDuration = match.duration();
    if ( segmentDuration == 0 )
        return -1;
    // levelTime is frozen during timeouts, matching the paused match clock.
    int64 segmentElapsed = int64( levelTime ) - g_wfRankedSegmentLevelStart;
    return int64( segmentDuration ) - segmentElapsed;
}

void WF_Ranked_RecordForfeitByTeam( int abandoningGameTeam, Entity @ent )
{
    if ( !g_wfRankedMatchActive || g_wfRankedForfeit )
        return;

    WfRankedPlayerSlot @abandonSlot = @WF_Ranked_GetSlotForTeam( abandoningGameTeam );
    if ( @abandonSlot != null && @ent != null )
        WF_Ranked_CaptureSlotFromEntity( @abandonSlot, @ent );

    // Snapshot remaining opponent before match state tears down
    WF_Ranked_SnapshotActiveTeams();

    g_wfRankedForfeit = true;
    if ( abandoningGameTeam == TEAM_ALPHA && g_wfRankedTeam1.active )
        g_wfRankedForfeitWinnerTeam = 1;
    else if ( abandoningGameTeam == TEAM_BETA && g_wfRankedTeam0.active )
        g_wfRankedForfeitWinnerTeam = 0;
    else
        g_wfRankedForfeitWinnerTeam = -1;
}

// ---------------------------------------------------------------------------
// JSON Serialization
// ---------------------------------------------------------------------------

String WF_Ranked_SerializeWeapons( WfRankedPlayerSlot @slot )
{
    String jsonOut = "{";
    bool first = true;

    for ( int i = 0; i < WF_RANKED_WEAP_COUNT; i++ )
    {
        int shots = slot.weapShots[i];
        int hits = slot.weapHits[i];
        int damage = slot.weapDamage[i];

        if ( shots == 0 && hits == 0 && damage == 0 )
            continue;

        if ( !first )
            jsonOut += ",";
        first = false;

        jsonOut += WF_Ranked_JsonString( WF_Ranked_WeaponKeyForIndex( i ) ) + ":{"
            + "\"shots\":" + shots
            + ",\"hits\":" + hits
            + ",\"damage\":" + damage
            + "}";
    }

    jsonOut += "}";
    return jsonOut;
}

String WF_Ranked_SerializePlayer( WfRankedPlayerSlot @slot )
{
    String jsonOut = "{";
    jsonOut += "\"steamId\":" + WF_Ranked_JsonNullableString( slot.steamId );
    jsonOut += ",\"clientNum\":" + slot.clientNum;
    jsonOut += ",\"rawName\":" + WF_Ranked_JsonString( slot.rawName );
    jsonOut += ",\"isBot\":" + ( slot.isBot ? "true" : "false" );
    jsonOut += ",\"score\":" + slot.score;
    jsonOut += ",\"frags\":" + slot.frags;
    jsonOut += ",\"deaths\":" + slot.deaths;
    jsonOut += ",\"suicides\":" + slot.suicides;
    jsonOut += ",\"damageGiven\":" + slot.damageGiven;
    jsonOut += ",\"damageTaken\":" + slot.damageTaken;
    jsonOut += ",\"healthTaken\":" + slot.healthTaken;
    jsonOut += ",\"armorTaken\":" + slot.armorTaken;
    jsonOut += ",\"items\":{"
        + "\"megaHealth\":" + slot.megaHealth
        + ",\"redArmor\":" + slot.redArmor
        + ",\"yellowArmor\":" + slot.yellowArmor
        + ",\"greenArmor\":" + slot.greenArmor
        + ",\"armorShards\":" + slot.armorShards
        + "}";
    jsonOut += ",\"weapons\":" + WF_Ranked_SerializeWeapons( @slot );
    jsonOut += ",\"highlights\":{"
        + "\"midairKills\":" + slot.midairKills
        + ",\"gunbladeMeleeKills\":" + slot.gunbladeMeleeKills
        + ",\"telefrags\":" + slot.telefrags
        + ",\"maxDeficit\":" + slot.maxDeficit
        + ",\"buzzerBeater\":" + ( slot.buzzerBeater ? "true" : "false" )
        + ",\"firstBlood\":" + ( slot.firstBlood ? "true" : "false" )
        + ",\"maxKillstreak\":" + slot.maxKillstreak
        + ",\"speedKills\":" + slot.speedKills
        + ",\"maxKillSpeed\":" + slot.maxKillSpeed
        + ",\"lowHpKills\":" + slot.lowHpKills
        + ",\"regulationDamageDiff\":" + ( slot.regulationDamageDiff >= 0 ? ( "" + slot.regulationDamageDiff ) : "null" )
        + "}";
    jsonOut += "}";
    return jsonOut;
}

String WF_Ranked_SerializeTeam( WfRankedPlayerSlot @slot )
{
    String jsonOut = "{";
    jsonOut += "\"teamIndex\":" + slot.teamIndex;
    jsonOut += ",\"score\":" + slot.score;
    jsonOut += ",\"players\":[" + WF_Ranked_SerializePlayer( @slot ) + "]";
    jsonOut += "}";
    return jsonOut;
}

void WF_Ranked_WriteMatchLog()
{
    if ( g_wfRankedMatchWritten )
        return;

    // Refresh final stats from any players still on the teams (preserve forfeit snapshots)
    if ( !g_wfRankedForfeit )
        WF_Ranked_SnapshotActiveTeams();

    if ( !g_wfRankedTeam0.active && !g_wfRankedTeam1.active )
    {
        g_wfRankedMatchActive = false;
        return;
    }

    int64 endUnix = localTime;
    int64 startUnix = g_wfRankedStartUnix;
    if ( startUnix <= 0 )
        startUnix = endUnix;
    if ( endUnix < startUnix )
        endUnix = startUnix;

    int64 levelElapsedMs = int64( levelTime ) - g_wfRankedStartLevelTime;
    int64 elapsedMs = levelElapsedMs;
    if ( g_wfRankedClockValid && g_wfRankedEndServerTimeValid )
    {
        uint finalSegmentMs = g_wfRankedEndServerTime - g_wfRankedClockSegmentStart;
        int64 clockElapsedMs = g_wfRankedClockAccumMs + int64( finalSegmentMs );
        // levelTime can only lag the server clock; reject implausible values.
        if ( clockElapsedMs + 1000 >= levelElapsedMs && clockElapsedMs <= levelElapsedMs + 300000 )
            elapsedMs = clockElapsedMs;
    }

    int durationSeconds = int( elapsedMs / 1000 );
    if ( durationSeconds <= 0 && endUnix > startUnix )
        durationSeconds = int( endUnix - startUnix );
    if ( durationSeconds < 0 )
        durationSeconds = 0;

    int timeLimitSeconds = WF_Ranked_GetTimeLimitSeconds();
    int overtimeSeconds = 0;
    if ( timeLimitSeconds > 0 && durationSeconds > timeLimitSeconds )
        overtimeSeconds = durationSeconds - timeLimitSeconds;

    String mapName = WF_Ranked_GetMapName();
    String safeMapToken = WF_Ranked_SanitizeFileToken( mapName );
    String randomHex = WF_Ranked_RandomHex12();
    String matchUuid = "" + startUnix + "_duel_" + safeMapToken + "_" + randomHex;
    String serverSlug = WF_Ranked_GetServerSlug();
    String variant = gametype.name;
    if ( variant.empty() )
        variant = "duel_ranked";

    String teamsJson = "[";
    bool firstTeam = true;
    if ( g_wfRankedTeam0.active )
    {
        teamsJson += WF_Ranked_SerializeTeam( @g_wfRankedTeam0 );
        firstTeam = false;
    }
    if ( g_wfRankedTeam1.active )
    {
        if ( !firstTeam )
            teamsJson += ",";
        teamsJson += WF_Ranked_SerializeTeam( @g_wfRankedTeam1 );
    }
    teamsJson += "]";

    String forfeitWinnerJson = ( g_wfRankedForfeit && g_wfRankedForfeitWinnerTeam >= 0 )
        ? ( "" + g_wfRankedForfeitWinnerTeam )
        : "null";

    String json = "{";
    json += "\"schemaVersion\":" + WF_RANKED_SCHEMA_VERSION;
    json += ",\"matchUuid\":" + WF_Ranked_JsonString( matchUuid );
    json += ",\"serverSlug\":" + WF_Ranked_JsonString( serverSlug );
    json += ",\"gametype\":\"duel\"";
    json += ",\"gametypeVariant\":" + WF_Ranked_JsonString( variant );
    json += ",\"map\":" + WF_Ranked_JsonString( mapName );
    json += ",\"startedAt\":" + WF_Ranked_JsonString( WF_Ranked_FormatIsoUtc( startUnix ) );
    json += ",\"endedAt\":" + WF_Ranked_JsonString( WF_Ranked_FormatIsoUtc( endUnix ) );
    json += ",\"durationSeconds\":" + durationSeconds;
    json += ",\"timeLimitSeconds\":" + timeLimitSeconds;
    json += ",\"overtimeSeconds\":" + overtimeSeconds;
    json += ",\"forfeit\":" + ( g_wfRankedForfeit ? "true" : "false" );
    json += ",\"forfeitWinnerTeam\":" + forfeitWinnerJson;
    json += ",\"demoFilename\":null";
    json += ",\"clips\":" + WF_Ranked_Clips_SerializeJson();
    json += ",\"teams\":" + teamsJson;
    json += "}\n";

    String filePath = "matchlogs/" + matchUuid + ".json";
    G_WriteFile( filePath, json );
    if ( G_FileExists( filePath ) )
    {
        g_wfRankedMatchWritten = true;
        g_wfRankedMatchActive = false;
        G_Print( "[warfork-ranked] Wrote match log: " + filePath + "\n" );
    }
    else
    {
        G_Print( "[warfork-ranked] ERROR: Failed to write match log: " + filePath + "\n" );
    }
}

// ---------------------------------------------------------------------------
// Lifecycle Hooks Called from duel_ranked.as
// ---------------------------------------------------------------------------

void WF_Ranked_Init()
{
    g_wfRankedDuelItemsRestored = false;
    g_wfRankedLastSeenTimelimit = WF_Ranked_GetTimeLimitMinutes();
    g_wfRankedLastTimelimitCheckTime = 0;
    g_wfRankedTimelimitEmptySinceTime = -1;
    WF_Ranked_ResetState();
    String serverSlug = WF_Ranked_GetServerSlug();
    String variant = gametype.name.empty() ? "duel_ranked" : gametype.name;
    G_Print( "[warfork-ranked] Match logger active (serverSlug=" + serverSlug + ", variant=" + variant + ")\n" );
    if ( !WF_Ranked_IsSteamAuthEnabled() )
    {
        G_Print( "[warfork-ranked] WARNING: sv_useSteamAuth is 0; SteamIDs will not be trusted and matches will be logged as unranked.\n" );
    }
}

// ---------------------------------------------------------------------------
// Pre-Finish Native Duel Item Restoration (for duel_ranked)
// ---------------------------------------------------------------------------

bool WF_Ranked_LookupDuelMegaOriginFromConfig( const String &in mapName, Vec3 &out origin )
{
    if ( !G_FileExists( WF_RANKED_DUEL_ITEMS_CFG ) )
        return false;

    const String @loaded = @G_LoadFile( WF_RANKED_DUEL_ITEMS_CFG );
    if ( @loaded == null )
        return false;

    uint cursor = 0;
    uint nextCursor = 0;
    String line;
    while ( WF_Ranked_NextLine( loaded, cursor, nextCursor, line ) )
    {
        cursor = nextCursor;
        String tokMap = line.getToken( 0 );
        if ( tokMap.empty() )
            continue;

        String tokX = line.getToken( 1 );
        String tokY = line.getToken( 2 );
        String tokZ = line.getToken( 3 );

        if ( tokX.empty() || tokY.empty() || tokZ.empty() )
            continue;

        if ( tokMap.tolower() == mapName )
        {
            origin = Vec3( float( tokX.toInt() ), float( tokY.toInt() ), float( tokZ.toInt() ) );
            return true;
        }
    }

    return false;
}

bool WF_Ranked_LookupDuelMegaOrigin( const String &in mapName, Vec3 &out origin )
{
    if ( WF_Ranked_LookupDuelMegaOriginFromConfig( mapName, origin ) )
        return true;

    if ( mapName == "wfdm1" )
    {
        origin = Vec3( 288.0f, -288.0f, 192.0f );
        return true;
    }
    if ( mapName == "wdm1_014" )
    {
        origin = Vec3( -144.0f, -720.0f, -16.0f );
        return true;
    }
    if ( mapName == "#q3dm6" )
    {
        origin = Vec3( -576.0f, -256.0f, 136.0f );
        return true;
    }

    return false;
}

void WF_Ranked_EnsureDuelItems()
{
    if ( g_wfRankedDuelItemsRestored )
        return;

    String mapName = WF_Ranked_GetMapName();
    Vec3 origin;
    if ( !WF_Ranked_LookupDuelMegaOrigin( mapName, origin ) )
    {
        g_wfRankedDuelItemsRestored = true;
        return;
    }

    g_wfRankedDuelItemsRestored = true;

    Entity @mh = @G_SpawnEntity( "item_health_mega" );
    if ( @mh != null )
    {
        mh.origin = origin;
        mh.angles = Vec3( 0.0f, 0.0f, 0.0f );
        mh.spawnFlags = 0;
        GENERIC_SpawnItem( @mh, HEALTH_MEGA );
        G_Print( "[warfork-ranked] Restored native duel item_health_mega on " + mapName
            + " at (" + int( origin.x ) + ", " + int( origin.y ) + ", " + int( origin.z ) + ")\n" );
    }
}

void WF_Ranked_OnSpawnGametype()
{
    g_wfRankedLastSeenTimelimit = WF_Ranked_GetTimeLimitMinutes();
    g_wfRankedLastTimelimitCheckTime = 0;
    g_wfRankedTimelimitEmptySinceTime = -1;

    if ( g_wfRankedDuelItemsRestored )
        return;

    String mapName = WF_Ranked_GetMapName();
    Vec3 origin;
    if ( WF_Ranked_LookupDuelMegaOrigin( mapName, origin ) )
    {
        G_Print( "[warfork-ranked] WARNING: Map '" + mapName + "' had no pre-finish hook entity; duel item_health_mega was not restored.\n" );
    }
}

void WF_Ranked_OnWarmup()
{
    WF_Ranked_ResetState();
}

void WF_Ranked_OnCountdown()
{
    int curTl = WF_Ranked_GetTimeLimitMinutes();
    g_wfRankedLastSeenTimelimit = curTl;
    if ( curTl != WF_RANKED_REQUIRED_TIMELIMIT_MIN )
    {
        WF_Ranked_PrintChunked( null,
            "^1[Warfork Ranked]^7 Notice: Timelimit is ^3" + curTl + " min^7 (not 10 min) — this match will NOT be tracked, rated, or eligible for achievements.\n" );
    }
}

void WF_Ranked_OnMatchStart()
{
    WF_Ranked_ResetState();
    g_wfRankedMatchActive = true;
    int curTl = WF_Ranked_GetTimeLimitMinutes();
    g_wfRankedLastSeenTimelimit = curTl;
    if ( curTl != WF_RANKED_REQUIRED_TIMELIMIT_MIN )
        g_wfRankedMatchHadNonStandardTimelimit = true;
    g_wfRankedStartUnix = localTime;
    g_wfRankedStartLevelTime = levelTime;
    g_wfRankedLastSnapshotTime = levelTime;
    // GT_MatchStateStarted runs after the engine set GAMELONG_MATCHSTART = serverTime.
    g_wfRankedClockValid = true;
    g_wfRankedClockSegmentStart = match.startTime();
    g_wfRankedClockAccumMs = 0;
    g_wfRankedPausedAccumMs = 0;
    g_wfRankedSegmentLevelStart = levelTime;
    WF_Ranked_SnapshotActiveTeams();
    WF_Ranked_AnnounceMatchStart();
}

void WF_Ranked_OnThink()
{
    if ( !g_wfRankedMatchActive || match.getState() != MATCH_STATE_PLAYTIME )
        return;

    WF_Ranked_TrackPlayClock();

    if ( !g_wfRankedOvertimeCaptured && match.isExtended() )
    {
        g_wfRankedOvertimeCaptured = true;
        WF_Ranked_SnapshotActiveTeams();
        if ( g_wfRankedTeam0.active && g_wfRankedTeam1.active )
        {
            int diff = g_wfRankedTeam0.damageGiven - g_wfRankedTeam1.damageGiven;
            if ( diff < 0 )
                diff = -diff;
            g_wfRankedTeam0.regulationDamageDiff = diff;
            g_wfRankedTeam1.regulationDamageDiff = diff;
        }
    }

    if ( !g_wfRankedForfeit && levelTime - g_wfRankedLastSnapshotTime >= WF_RANKED_SNAPSHOT_INTERVAL_MS )
    {
        g_wfRankedLastSnapshotTime = levelTime;
        WF_Ranked_SnapshotActiveTeams();
    }
}

void WF_Ranked_OnScoreEvent( Client @client, const String &in score_event, const String &in args )
{
    if ( score_event == "disconnect" )
    {
        WF_Ranked_ClearClientAnnouncement( @client );
    }

    if ( !g_wfRankedMatchActive || match.getState() != MATCH_STATE_PLAYTIME )
        return;

    if ( score_event == "pickup" )
    {
        WfRankedPlayerSlot @slot = @WF_Ranked_GetSlotForClient( @client );
        if ( @slot == null )
            return;

        String itemClass = args.getToken( 0 ).tolower();
        if ( itemClass == "item_health_mega" )
            slot.megaHealth++;
        else if ( itemClass == "item_armor_ra" )
            slot.redArmor++;
        else if ( itemClass == "item_armor_ya" )
            slot.yellowArmor++;
        else if ( itemClass == "item_armor_ga" )
            slot.greenArmor++;
        else if ( itemClass == "item_armor_shard" )
            slot.armorShards++;
    }
    else if ( score_event == "disconnect" )
    {
        if ( @client == null )
            return;

        Entity @ent = @client.getEnt();
        if ( @ent != null && ( ent.team == TEAM_ALPHA || ent.team == TEAM_BETA ) )
        {
            WF_Ranked_RecordForfeitByTeam( ent.team, @ent );
        }
        else
        {
            WfRankedPlayerSlot @slot = @WF_Ranked_GetSlotForClient( @client );
            if ( @slot != null )
            {
                int slotGameTeam = ( slot.teamIndex == 0 ) ? TEAM_ALPHA : TEAM_BETA;
                WF_Ranked_RecordForfeitByTeam( slotGameTeam, @ent );
            }
        }
    }
    else if ( score_event == "dmg" )
    {
        int targetNum = args.getToken( 0 ).toInt();
        int dmgMod = args.getToken( 2 ).toInt();
        Entity @target = @G_GetEntity( targetNum );
        if ( @target != null && @target.client != null )
        {
            WfRankedPlayerSlot @victimSlot = @WF_Ranked_GetSlotForClient( @target.client );
            if ( @victimSlot != null && @client != @target.client )
            {
                victimSlot.lastDmgMod = dmgMod;
                victimSlot.lastDmgTime = levelTime;
            }
        }
    }
    else if ( score_event == "award" )
    {
        if ( @client != null )
        {
            WfRankedPlayerSlot @slot = @WF_Ranked_GetSlotForClient( @client );
            if ( @slot != null )
            {
                if ( args.locate( "Air Rocket", 0 ) < args.len() || args.locate( "Air Grenade", 0 ) < args.len() )
                {
                    slot.lastAirAwardTime = levelTime;
                }
                if ( !g_wfRankedFirstBloodAwarded && args.locate( "First Frag", 0 ) < args.len() )
                {
                    slot.firstBlood = true;
                    g_wfRankedFirstBloodAwarded = true;
                }
            }
        }
    }
    else if ( score_event == "kill" )
    {
        int targetNum = args.getToken( 0 ).toInt();
        int inflictorNum = args.getToken( 1 ).toInt();
        String modToken = args.getToken( 2 );
        Entity @target = @G_GetEntity( targetNum );
        Entity @inflictor = @G_GetEntity( inflictorNum );
        Entity @attacker = ( @client != null ) ? @client.getEnt() : null;

        WfRankedPlayerSlot @victimSlot = ( @target != null && @target.client != null )
            ? @WF_Ranked_GetSlotForClient( @target.client )
            : null;

        if ( @victimSlot != null )
            victimSlot.currentKillstreak = 0;

        if ( @attacker != null && @attacker.client != null && @target != null && @target.client != null && @attacker != @target )
        {
            WfRankedPlayerSlot @attackerSlot = @WF_Ranked_GetSlotForClient( @attacker.client );
            if ( @attackerSlot != null )
            {
                if ( !g_wfRankedFirstBloodAwarded )
                {
                    attackerSlot.firstBlood = true;
                    g_wfRankedFirstBloodAwarded = true;
                }

                attackerSlot.currentKillstreak++;
                if ( attackerSlot.currentKillstreak > attackerSlot.maxKillstreak )
                    attackerSlot.maxKillstreak = attackerSlot.currentKillstreak;

                int64 nowLevel = int64( levelTime );
                int killMod = -1;
                if ( !modToken.empty() )
                    killMod = modToken.toInt();
                else if ( @victimSlot != null && victimSlot.lastDmgTime == nowLevel )
                    killMod = victimSlot.lastDmgMod;

                bool isExplosiveMod = ( killMod == MOD_ROCKET_S || killMod == MOD_ROCKET_W || killMod == MOD_GRENADE_S || killMod == MOD_GRENADE_W );
                if ( isExplosiveMod && ( @target.groundEntity == null || attackerSlot.lastAirAwardTime == nowLevel ) )
                    attackerSlot.midairKills++;

                if ( killMod == MOD_GUNBLADE_W || ( @inflictor == @attacker && attacker.client.weapon == WEAP_GUNBLADE && killMod != MOD_GUNBLADE_S ) )
                    attackerSlot.gunbladeMeleeKills++;

                if ( killMod == MOD_TELEFRAG || ( @inflictor != null && inflictor.classname == "trigger_teleport" ) )
                    attackerSlot.telefrags++;

                Vec3 avel = attacker.velocity;
                avel.z = 0.0f;
                int horizSpeed = int( avel.length() );
                if ( horizSpeed >= 700 )
                {
                    attackerSlot.speedKills++;
                    if ( horizSpeed > attackerSlot.maxKillSpeed )
                        attackerSlot.maxKillSpeed = horizSpeed;
                }

                int attackerHp = int( attacker.health );
                if ( attackerHp > 0 && attackerHp <= 10 )
                    attackerSlot.lowHpKills++;

                // match.endTime() is on the server clock, not levelTime, so derive
                // the remaining time from the current segment instead.
                int64 remainingMs = WF_Ranked_GetRemainingPlayMs();
                if ( remainingMs >= 0 && remainingMs <= 5000 )
                {
                    int newAttackerScore = attacker.client.stats.score;
                    int targetScore = target.client.stats.score;
                    if ( newAttackerScore == targetScore || newAttackerScore == targetScore + 1 )
                        attackerSlot.buzzerBeater = true;
                }
            }
        }

        WF_Ranked_SnapshotActiveTeams();

        if ( g_wfRankedTeam0.active && g_wfRankedTeam1.active )
        {
            int deficit0 = g_wfRankedTeam1.score - g_wfRankedTeam0.score;
            if ( deficit0 > g_wfRankedTeam0.maxDeficit )
                g_wfRankedTeam0.maxDeficit = deficit0;

            int deficit1 = g_wfRankedTeam0.score - g_wfRankedTeam1.score;
            if ( deficit1 > g_wfRankedTeam1.maxDeficit )
                g_wfRankedTeam1.maxDeficit = deficit1;
        }
    }
}

void WF_Ranked_OnPlayerTeamChange( Entity @ent, int old_team, int new_team )
{
    if ( @ent == null || old_team == new_team )
        return;

    if ( ( new_team == TEAM_ALPHA || new_team == TEAM_BETA ) && @ent.client != null )
        WF_Ranked_AnnounceClientIfNew( @ent.client );

    if ( !g_wfRankedMatchActive || match.getState() != MATCH_STATE_PLAYTIME )
        return;

    if ( g_wfRankedForfeit )
        return;

    if ( ( old_team == TEAM_ALPHA || old_team == TEAM_BETA ) && new_team == TEAM_SPECTATOR )
    {
        WF_Ranked_RecordForfeitByTeam( old_team, @ent );
    }
    else if ( new_team == TEAM_ALPHA || new_team == TEAM_BETA )
    {
        WfRankedPlayerSlot @slot = @WF_Ranked_GetSlotForTeam( new_team );
        if ( @slot != null )
            WF_Ranked_CaptureSlotFromEntity( @slot, @ent );
    }
}

void WF_Ranked_OnMatchEnd()
{
    if ( !g_wfRankedMatchActive )
        return;

    // Called from GT_MatchStateStarted( POSTMATCH ), after the engine reset
    // GAMELONG_MATCHSTART to the current serverTime.
    g_wfRankedEndServerTime = match.startTime();
    g_wfRankedEndServerTimeValid = true;

    int curTl = WF_Ranked_GetTimeLimitMinutes();
    if ( WF_Ranked_GetTimeLimitSeconds() != WF_RANKED_REQUIRED_TIMELIMIT_SEC || g_wfRankedMatchHadNonStandardTimelimit )
    {
        g_wfRankedMatchActive = false;
        WF_Ranked_PrintChunked( null,
            "^1[Warfork Ranked]^7 Non-10-minute duel (timelimit: ^3" + curTl + " min^7) — match was NOT tracked, rated, or eligible for achievements. Vote ^3callvote timelimit 10^7 to resume ranked play.\n" );
        return;
    }

    WF_Ranked_WriteMatchLog();
    WF_Ranked_Ratings_OnMatchEnd();
}

void WF_Ranked_OnShutdown()
{
    // If a mid-match forfeit triggered a sudden shutdown without entering
    // MATCH_STATE_POSTMATCH, flush the completed forfeit match log once.
    if ( g_wfRankedMatchActive && !g_wfRankedMatchWritten && g_wfRankedForfeit )
    {
        if ( WF_Ranked_GetTimeLimitSeconds() != WF_RANKED_REQUIRED_TIMELIMIT_SEC || g_wfRankedMatchHadNonStandardTimelimit )
        {
            g_wfRankedMatchActive = false;
            return;
        }
        WF_Ranked_WriteMatchLog();
    }
}

// ---------------------------------------------------------------------------
// Pre-Finish Map Entity Spawn Callbacks
// ---------------------------------------------------------------------------

void misc_capture_area_indicator( Entity @ent )
{
    WF_Ranked_EnsureDuelItems();
    if ( @ent != null )
        ent.freeEntity();
}

void weapon_lplasmagun( Entity @ent )
{
    WF_Ranked_EnsureDuelItems();
    if ( @ent != null )
        ent.freeEntity();
}

void light( Entity @ent )
{
    WF_Ranked_EnsureDuelItems();
    if ( @ent != null )
        ent.freeEntity();
}

// Replaces legacy_items.as so maps with item_health (e.g. #q3dm6) also
// trigger pre-finish Mega Health restoration without duplicate definitions.
void item_health( Entity @ent )
{
    Cvar cmMapHeader( "cm_mapHeader", "", 0 );
    Cvar cmMapVersion( "cm_mapVersion", "0", 0 );

    if ( cmMapHeader.string.empty() )
        Q1_item_health( @ent );
    else
        Q3_item_health( @ent );

    WF_Ranked_EnsureDuelItems();
}
