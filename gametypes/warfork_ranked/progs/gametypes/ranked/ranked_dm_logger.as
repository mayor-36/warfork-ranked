/*
Warfork Ranked — Ceremonial FFA Deathmatch Logger & Auto-Return (AngelScript)
License: MIT

Self-contained FFA DM logger loaded alongside `dm_ranked.as` via `dm_ranked.gt`.
Emits schemaVersion 1 JSON files into:
    matchlogs/{unix_ts}_dm_{map}_{rand}.json
matching `@warfork-ranked/shared`'s `matchLogSchema` verbatim (`gametype: "dm"`,
`gametypeVariant: "dm_ranked"`).

Also enforces Ceremonial DM safety cvars:
  - `wf_ranked_dm_timelimit` (3..30): applied to `g_timelimit` on map spawn.
  - `wf_ranked_dm_return` (default `"duel_ranked"`): auto-returns the server
    after postmatch + 10s grace OR after 60s with 0 human players connected.
*/

const int WF_DM_SCHEMA_VERSION = 1;
const int WF_DM_WEAP_COUNT = 8;
const uint WF_DM_SNAPSHOT_INTERVAL_MS = 1000;
const int64 WF_DM_POSTMATCH_RETURN_GRACE_MS = 10000;
const int64 WF_DM_EMPTY_RETURN_MS = 60000;
const int64 WF_DM_THINK_CHECK_MS = 500;
const uint WF_DM_MAX_TRACKED_PLAYERS = 32;

class WfDmPlayerRecord
{
    bool active;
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

    WfDmPlayerRecord()
    {
        this.weapShots.resize( WF_DM_WEAP_COUNT );
        this.weapHits.resize( WF_DM_WEAP_COUNT );
        this.weapDamage.resize( WF_DM_WEAP_COUNT );
        this.reset();
    }

    void reset()
    {
        this.active = false;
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
        for ( int i = 0; i < WF_DM_WEAP_COUNT; i++ )
        {
            this.weapShots[i] = 0;
            this.weapHits[i] = 0;
            this.weapDamage[i] = 0;
        }
    }
}

WfDmPlayerRecord[] g_wfDmPlayers;
bool g_wfDmMatchActive = false;
bool g_wfDmMatchWritten = false;
int64 g_wfDmStartUnix = 0;
int64 g_wfDmStartLevelTime = 0;
int64 g_wfDmLastSnapshotTime = 0;

int64 g_wfDmPostmatchStartedTime = -1;
int64 g_wfDmEmptySinceTime = -1;
int64 g_wfDmLastThinkCheckTime = 0;
bool g_wfDmReturnTriggered = false;

// ---------------------------------------------------------------------------
// Utility Helpers (self-contained for dm_ranked.gt)
// ---------------------------------------------------------------------------

int WF_DM_MaxInt( int a, int b )
{
    return a > b ? a : b;
}

String WF_DM_HexDigit( int nibble )
{
    const String HEX = "0123456789abcdef";
    return HEX.substr( nibble & 15, 1 );
}

String WF_DM_Pad2( int value )
{
    if ( value < 0 ) value = 0;
    if ( value < 10 ) return "0" + value;
    return "" + value;
}

String WF_DM_Pad4( int value )
{
    if ( value < 0 ) value = 0;
    if ( value < 10 ) return "000" + value;
    if ( value < 100 ) return "00" + value;
    if ( value < 1000 ) return "0" + value;
    return "" + value;
}

String WF_DM_FormatIsoUtc( int64 unixSeconds )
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

    return WF_DM_Pad4( year ) + "-" + WF_DM_Pad2( month ) + "-" + WF_DM_Pad2( day )
        + "T" + WF_DM_Pad2( hour ) + ":" + WF_DM_Pad2( minute ) + ":" + WF_DM_Pad2( second ) + "Z";
}

String WF_DM_JsonEscape( const String &in input )
{
    String outStr = "";
    uint length = input.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = input[i];
        if ( ch == 34 ) outStr += "\\\"";
        else if ( ch == 92 ) outStr += "\\\\";
        else if ( ch == 8 ) outStr += "\\b";
        else if ( ch == 12 ) outStr += "\\f";
        else if ( ch == 10 ) outStr += "\\n";
        else if ( ch == 13 ) outStr += "\\r";
        else if ( ch == 9 ) outStr += "\\t";
        else if ( ch < 32 ) outStr += "\\u00" + WF_DM_HexDigit( int( ch >> 4 ) ) + WF_DM_HexDigit( int( ch & 15 ) );
        else if ( ch == 127 ) outStr += "?";
        else if ( ch < 128 ) outStr += input.substr( i, 1 );
        else
        {
            bool validUtf8 = false;
            uint seqLen = 1;
            if ( ch >= 0xC2 && ch <= 0xDF && i + 1 < length )
            {
                uint8 b1 = input[i + 1];
                if ( ( b1 & 0xC0 ) == 0x80 ) { validUtf8 = true; seqLen = 2; }
            }
            else if ( ch >= 0xE0 && ch <= 0xEF && i + 2 < length )
            {
                uint8 b1 = input[i + 1];
                uint8 b2 = input[i + 2];
                if ( ( b1 & 0xC0 ) == 0x80 && ( b2 & 0xC0 ) == 0x80 )
                {
                    if ( !( ch == 0xE0 && b1 < 0xA0 ) && !( ch == 0xED && b1 >= 0xA0 ) )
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
                    if ( !( ch == 0xF0 && b1 < 0x90 ) && !( ch == 0xF4 && b1 >= 0x90 ) )
                    {
                        validUtf8 = true;
                        seqLen = 4;
                    }
                }
            }
            if ( validUtf8 )
            {
                outStr += input.substr( i, seqLen );
                i += seqLen - 1;
            }
            else
            {
                outStr += "?";
            }
        }
    }
    return outStr;
}

String WF_DM_JsonString( const String &in input )
{
    return "\"" + WF_DM_JsonEscape( input ) + "\"";
}

String WF_DM_JsonNullableString( const String &in input )
{
    if ( input.empty() )
        return "null";
    return WF_DM_JsonString( input );
}

String WF_DM_SanitizeFileToken( const String &in input )
{
    String lower = input.tolower();
    String outStr = "";
    uint length = lower.len();
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = lower[i];
        if ( ( ch >= 48 && ch <= 57 ) || ( ch >= 97 && ch <= 122 ) || ch == 45 || ch == 95 )
            outStr += lower.substr( i, 1 );
        else
            outStr += "_";
    }
    return outStr.empty() ? "unknown" : outStr;
}

String WF_DM_TruncateUtf8( const String &in input, uint maxBytes )
{
    if ( input.len() <= maxBytes )
        return input;
    uint cut = maxBytes;
    while ( cut > 0 && ( input[cut] & 0xC0 ) == 0x80 )
        cut--;
    return input.substr( 0, cut );
}

int64 WF_DM_ParseInt64( const String &in s )
{
    uint length = s.len();
    if ( length == 0 )
        return -1;
    int64 maxDiv10 = int64( 1000000000 ) * int64( 922337203 ) + int64( 685477580 );
    int64 result = 0;
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = s[i];
        if ( ch < 48 || ch > 57 )
            return -1;
        int64 digit = int64( ch - 48 );
        if ( result > maxDiv10 || ( result == maxDiv10 && digit > 7 ) )
            return -1;
        result = result * 10 + digit;
    }
    return result;
}

bool WF_DM_IsValidSteamId64( const String &in candidate )
{
    if ( candidate.len() != 17 )
        return false;
    for ( uint i = 0; i < 17; i++ )
    {
        if ( candidate[i] < 48 || candidate[i] > 57 )
            return false;
    }
    int64 parsed = WF_DM_ParseInt64( candidate );
    int64 minId = int64( 76561197 ) * int64( 1000000000 ) + int64( 960265729 );
    int64 maxId = int64( 76561202 ) * int64( 1000000000 ) + int64( 255233023 );
    return parsed >= minId && parsed <= maxId;
}

String WF_DM_ExtractSteamId( Client @client )
{
    if ( @client == null || client.isBot() )
        return "";

    Cvar authCvar( "sv_useSteamAuth", "0", 0 );
    if ( authCvar.integer == 0 )
        return "";

    Cvar keyCvar( "wf_ranked_steamid_key", "steam_id", 0 );
    String key = keyCvar.string.getToken( 0 );
    if ( key.empty() )
        key = "steam_id";

    String candidate = client.getUserInfoKey( key );
    return WF_DM_IsValidSteamId64( candidate ) ? candidate : "";
}

String WF_DM_RandomHex12()
{
    String outStr = "";
    for ( int i = 0; i < 12; i++ )
    {
        int mixed = ( rand() ^ int( ( levelTime >> ( i & 7 ) ) + localTime + i * 31 ) ) & 15;
        outStr += WF_DM_HexDigit( mixed );
    }
    return outStr;
}

String WF_DM_GetServerSlug()
{
    Cvar slugCvar( "wf_ranked_server_slug", "eu-duel-1", 0 );
    String slug = slugCvar.string.getToken( 0 );
    return slug.empty() ? "eu-duel-1" : slug;
}

String WF_DM_GetMapName()
{
    Cvar mapCvar( "mapname", "unknown", 0 );
    String map = mapCvar.string.getToken( 0 ).tolower();
    return map.empty() ? "unknown" : map;
}

int WF_DM_GetTimeLimitSeconds()
{
    Cvar tlCvar( "g_timelimit", "10", 0 );
    return tlCvar.integer > 0 ? tlCvar.integer * 60 : 0;
}

int WF_DM_WeaponTagForIndex( int idx )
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

String WF_DM_WeaponKeyForIndex( int idx )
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

bool WF_DM_IsSafeSlugToken( const String &in token )
{
    uint length = token.len();
    if ( length == 0 || length > 64 )
        return false;
    for ( uint i = 0; i < length; i++ )
    {
        uint8 ch = token[i];
        bool ok = ( ch >= 97 && ch <= 122 )
            || ( ch >= 48 && ch <= 57 )
            || ch == 45 || ch == 95 || ch == 35;
        if ( !ok )
            return false;
    }
    return true;
}

// ---------------------------------------------------------------------------
// Player Tracking & Match Log Serialization
// ---------------------------------------------------------------------------

void WF_DM_ResetState()
{
    g_wfDmPlayers.resize( 0 );
    g_wfDmMatchActive = false;
    g_wfDmMatchWritten = false;
    g_wfDmStartUnix = 0;
    g_wfDmStartLevelTime = 0;
    g_wfDmLastSnapshotTime = 0;
    g_wfDmPostmatchStartedTime = -1;
}

WfDmPlayerRecord @WF_DM_FindOrCreateRecord( Client @client )
{
    if ( @client == null )
        return null;
    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return null;

    int cnum = WF_DM_MaxInt( 0, ent.playerNum );
    String sid = WF_DM_ExtractSteamId( @client );

    // Match by SteamID first if present, else by clientNum.
    if ( !sid.empty() )
    {
        for ( uint i = 0; i < g_wfDmPlayers.length(); i++ )
        {
            if ( g_wfDmPlayers[i].active && g_wfDmPlayers[i].steamId == sid )
                return @g_wfDmPlayers[i];
        }
    }
    for ( uint i = 0; i < g_wfDmPlayers.length(); i++ )
    {
        if ( g_wfDmPlayers[i].active && g_wfDmPlayers[i].clientNum == cnum && g_wfDmPlayers[i].isBot == client.isBot() )
        {
            if ( sid.empty() || g_wfDmPlayers[i].steamId.empty() || g_wfDmPlayers[i].steamId == sid )
                return @g_wfDmPlayers[i];
        }
    }

    if ( g_wfDmPlayers.length() >= WF_DM_MAX_TRACKED_PLAYERS )
        return null;

    uint pos = g_wfDmPlayers.length();
    g_wfDmPlayers.resize( pos + 1 );
    g_wfDmPlayers[pos].reset();
    g_wfDmPlayers[pos].active = true;
    g_wfDmPlayers[pos].clientNum = cnum;
    return @g_wfDmPlayers[pos];
}

void WF_DM_CaptureClient( Client @client )
{
    if ( @client == null )
        return;
    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    WfDmPlayerRecord @rec = @WF_DM_FindOrCreateRecord( @client );
    if ( @rec == null )
        return;

    rec.active = true;
    rec.clientNum = WF_DM_MaxInt( 0, ent.playerNum );
    rec.isBot = client.isBot();

    if ( rec.isBot )
    {
        rec.steamId = "";
        rec.steamIdTampered = false;
    }
    else if ( !rec.steamIdTampered )
    {
        String extracted = WF_DM_ExtractSteamId( @client );
        if ( !extracted.empty() )
        {
            if ( !rec.steamId.empty() && rec.steamId != extracted )
            {
                rec.steamId = "";
                rec.steamIdTampered = true;
            }
            else if ( rec.steamId.empty() )
            {
                rec.steamId = extracted;
            }
        }
    }

    String name = WF_DM_TruncateUtf8( client.name, 128 );
    if ( name.empty() )
        name = "Player" + rec.clientNum;
    rec.rawName = name;

    rec.score = client.stats.score;
    rec.frags = client.stats.frags;
    rec.deaths = WF_DM_MaxInt( 0, client.stats.deaths );
    rec.suicides = WF_DM_MaxInt( 0, client.stats.suicides );
    rec.damageGiven = WF_DM_MaxInt( 0, client.stats.totalDamageGiven );
    rec.damageTaken = WF_DM_MaxInt( 0, client.stats.totalDamageReceived );
    rec.healthTaken = WF_DM_MaxInt( 0, client.stats.healthTaken );
    rec.armorTaken = WF_DM_MaxInt( 0, client.stats.armorTaken );

    for ( int i = 0; i < WF_DM_WEAP_COUNT; i++ )
    {
        int weapTag = WF_DM_WeaponTagForIndex( i );
        int shots = 0;
        int hits = 0;
        int damage = 0;

        Item @weapItem = @G_GetItem( weapTag );
        if ( @weapItem != null )
        {
            if ( weapItem.ammoTag != AMMO_NONE )
            {
                shots += WF_DM_MaxInt( 0, client.stats.accuracyShots( weapItem.ammoTag ) );
                hits += WF_DM_MaxInt( 0, client.stats.accuracyHits( weapItem.ammoTag ) );
                damage += WF_DM_MaxInt( 0, client.stats.accuracyDamage( weapItem.ammoTag ) );
            }
            if ( weapItem.weakAmmoTag != AMMO_NONE && weapItem.weakAmmoTag != weapItem.ammoTag )
            {
                shots += WF_DM_MaxInt( 0, client.stats.accuracyShots( weapItem.weakAmmoTag ) );
                hits += WF_DM_MaxInt( 0, client.stats.accuracyHits( weapItem.weakAmmoTag ) );
                damage += WF_DM_MaxInt( 0, client.stats.accuracyDamage( weapItem.weakAmmoTag ) );
            }
        }

        rec.weapShots[i] = shots;
        rec.weapHits[i] = hits;
        rec.weapDamage[i] = damage;
    }
}

void WF_DM_SnapshotActivePlayers()
{
    Team @team = @G_GetTeam( TEAM_PLAYERS );
    if ( @team == null )
        return;

    for ( int i = 0; @team.ent( i ) != null; i++ )
    {
        Entity @ent = @team.ent( i );
        if ( @ent != null && @ent.client != null )
            WF_DM_CaptureClient( @ent.client );
    }
}

String WF_DM_SerializeWeapons( WfDmPlayerRecord @rec )
{
    String outStr = "{";
    bool first = true;
    for ( int i = 0; i < WF_DM_WEAP_COUNT; i++ )
    {
        int shots = rec.weapShots[i];
        int hits = rec.weapHits[i];
        int damage = rec.weapDamage[i];
        if ( shots == 0 && hits == 0 && damage == 0 )
            continue;
        if ( !first )
            outStr += ",";
        first = false;
        outStr += WF_DM_JsonString( WF_DM_WeaponKeyForIndex( i ) ) + ":{"
            + "\"shots\":" + shots
            + ",\"hits\":" + hits
            + ",\"damage\":" + damage
            + "}";
    }
    outStr += "}";
    return outStr;
}

String WF_DM_SerializePlayer( WfDmPlayerRecord @rec )
{
    String outStr = "{";
    outStr += "\"steamId\":" + WF_DM_JsonNullableString( rec.steamId );
    outStr += ",\"clientNum\":" + rec.clientNum;
    outStr += ",\"rawName\":" + WF_DM_JsonString( rec.rawName );
    outStr += ",\"isBot\":" + ( rec.isBot ? "true" : "false" );
    outStr += ",\"score\":" + rec.score;
    outStr += ",\"frags\":" + rec.frags;
    outStr += ",\"deaths\":" + rec.deaths;
    outStr += ",\"suicides\":" + rec.suicides;
    outStr += ",\"damageGiven\":" + rec.damageGiven;
    outStr += ",\"damageTaken\":" + rec.damageTaken;
    outStr += ",\"healthTaken\":" + rec.healthTaken;
    outStr += ",\"armorTaken\":" + rec.armorTaken;
    outStr += ",\"items\":{"
        + "\"megaHealth\":" + rec.megaHealth
        + ",\"redArmor\":" + rec.redArmor
        + ",\"yellowArmor\":" + rec.yellowArmor
        + ",\"greenArmor\":" + rec.greenArmor
        + ",\"armorShards\":" + rec.armorShards
        + "}";
    outStr += ",\"weapons\":" + WF_DM_SerializeWeapons( @rec );
    outStr += "}";
    return outStr;
}

void WF_DM_WriteMatchLog()
{
    if ( g_wfDmMatchWritten )
        return;

    WF_DM_SnapshotActivePlayers();
    if ( g_wfDmPlayers.length() == 0 )
    {
        g_wfDmMatchActive = false;
        return;
    }

    int64 endUnix = localTime;
    int64 startUnix = g_wfDmStartUnix > 0 ? g_wfDmStartUnix : endUnix;
    if ( endUnix < startUnix )
        endUnix = startUnix;

    int64 elapsedMs = int64( levelTime ) - g_wfDmStartLevelTime;
    int durationSeconds = int( elapsedMs / 1000 );
    if ( durationSeconds <= 0 && endUnix > startUnix )
        durationSeconds = int( endUnix - startUnix );
    if ( durationSeconds < 0 )
        durationSeconds = 0;

    int timeLimitSeconds = WF_DM_GetTimeLimitSeconds();
    int overtimeSeconds = 0;
    if ( timeLimitSeconds > 0 && durationSeconds > timeLimitSeconds )
        overtimeSeconds = durationSeconds - timeLimitSeconds;

    int topScore = g_wfDmPlayers[0].score;
    String playersJson = "[";
    for ( uint i = 0; i < g_wfDmPlayers.length(); i++ )
    {
        if ( i > 0 )
            playersJson += ",";
        if ( g_wfDmPlayers[i].score > topScore )
            topScore = g_wfDmPlayers[i].score;
        playersJson += WF_DM_SerializePlayer( @g_wfDmPlayers[i] );
    }
    playersJson += "]";

    String mapName = WF_DM_GetMapName();
    String safeMap = WF_DM_SanitizeFileToken( mapName );
    String matchUuid = "" + startUnix + "_dm_" + safeMap + "_" + WF_DM_RandomHex12();
    String serverSlug = WF_DM_GetServerSlug();
    String variant = gametype.name.empty() ? "dm_ranked" : gametype.name;

    String json = "{";
    json += "\"schemaVersion\":" + WF_DM_SCHEMA_VERSION;
    json += ",\"matchUuid\":" + WF_DM_JsonString( matchUuid );
    json += ",\"serverSlug\":" + WF_DM_JsonString( serverSlug );
    json += ",\"gametype\":\"dm\"";
    json += ",\"gametypeVariant\":" + WF_DM_JsonString( variant );
    json += ",\"map\":" + WF_DM_JsonString( mapName );
    json += ",\"startedAt\":" + WF_DM_JsonString( WF_DM_FormatIsoUtc( startUnix ) );
    json += ",\"endedAt\":" + WF_DM_JsonString( WF_DM_FormatIsoUtc( endUnix ) );
    json += ",\"durationSeconds\":" + durationSeconds;
    json += ",\"timeLimitSeconds\":" + timeLimitSeconds;
    json += ",\"overtimeSeconds\":" + overtimeSeconds;
    json += ",\"forfeit\":false";
    json += ",\"forfeitWinnerTeam\":null";
    json += ",\"demoFilename\":null";
    json += ",\"clips\":[]";
    json += ",\"teams\":[{\"teamIndex\":0,\"score\":" + topScore + ",\"players\":" + playersJson + "}]";
    json += "}\n";

    String filePath = "matchlogs/" + matchUuid + ".json";
    G_WriteFile( filePath, json );
    if ( G_FileExists( filePath ) )
    {
        g_wfDmMatchWritten = true;
        g_wfDmMatchActive = false;
        G_Print( "[warfork-ranked] Wrote DM match log: " + filePath + "\n" );
    }
    else
    {
        G_Print( "[warfork-ranked] ERROR: Failed to write DM match log: " + filePath + "\n" );
    }
}

// ---------------------------------------------------------------------------
// Auto-Return Safety to `duel_ranked`
// ---------------------------------------------------------------------------

void WF_DM_TriggerAutoReturn( const String &in reason )
{
    if ( g_wfDmReturnTriggered )
        return;
    g_wfDmReturnTriggered = true;

    Cvar retGtCvar( "wf_ranked_dm_return", "duel_ranked", 0 );
    String retGt = retGtCvar.string.getToken( 0 ).tolower();
    if ( !WF_DM_IsSafeSlugToken( retGt ) )
        retGt = "duel_ranked";

    Cvar retMapCvar( "wf_ranked_dm_return_map", "", 0 );
    String retMap = retMapCvar.string.getToken( 0 ).tolower();
    if ( !WF_DM_IsSafeSlugToken( retMap ) )
    {
        Cvar maplistCvar( "g_maplist", "", 0 );
        retMap = maplistCvar.string.getToken( 0 ).tolower();
    }
    if ( !WF_DM_IsSafeSlugToken( retMap ) )
        retMap = "wfdm12";

    G_Print( "[warfork-ranked] DM auto-return (" + reason + "): switching to gametype "
        + retGt + " on map " + retMap + "\n" );
    G_CmdExecute( "gametype " + retGt + "\n" );
    G_CmdExecute( "map " + retMap + "\n" );
}

// ---------------------------------------------------------------------------
// Lifecycle Hooks Called from dm_ranked.as
// ---------------------------------------------------------------------------

void WF_DM_Init()
{
    WF_DM_ResetState();
    g_wfDmEmptySinceTime = -1;
    g_wfDmLastThinkCheckTime = 0;
    g_wfDmReturnTriggered = false;
    G_Print( "[warfork-ranked] DM logger active (serverSlug=" + WF_DM_GetServerSlug() + ")\n" );
}

void WF_DM_OnSpawnGametype()
{
    WF_DM_ResetState();
    g_wfDmEmptySinceTime = -1;
    g_wfDmLastThinkCheckTime = 0;
    g_wfDmReturnTriggered = false;

    // Apply `wf_ranked_dm_timelimit` (3..30 minutes) if set by RCON provisioning.
    Cvar dmTlCvar( "wf_ranked_dm_timelimit", "0", 0 );
    int dmTl = dmTlCvar.integer;
    if ( dmTl >= 3 && dmTl <= 30 )
    {
        Cvar gTlCvar( "g_timelimit", "10", 0 );
        gTlCvar.set( "" + dmTl );
        G_Print( "[warfork-ranked] Applied wf_ranked_dm_timelimit=" + dmTl + "m\n" );
    }
}

void WF_DM_OnWarmup()
{
    WF_DM_ResetState();
}

void WF_DM_OnMatchStart()
{
    WF_DM_ResetState();
    g_wfDmMatchActive = true;
    g_wfDmStartUnix = localTime;
    g_wfDmStartLevelTime = int64( levelTime );
    g_wfDmLastSnapshotTime = int64( levelTime );
    WF_DM_SnapshotActivePlayers();
}

void WF_DM_OnScoreEvent( Client @client, const String &in score_event, const String &in args )
{
    if ( !g_wfDmMatchActive || match.getState() != MATCH_STATE_PLAYTIME )
        return;

    if ( score_event == "pickup" )
    {
        WfDmPlayerRecord @rec = @WF_DM_FindOrCreateRecord( @client );
        if ( @rec == null )
            return;

        String itemClass = args.getToken( 0 ).tolower();
        if ( itemClass == "item_health_mega" ) rec.megaHealth++;
        else if ( itemClass == "item_armor_ra" ) rec.redArmor++;
        else if ( itemClass == "item_armor_ya" ) rec.yellowArmor++;
        else if ( itemClass == "item_armor_ga" ) rec.greenArmor++;
        else if ( itemClass == "item_armor_shard" ) rec.armorShards++;
    }
    else if ( score_event == "disconnect" )
    {
        if ( @client != null )
            WF_DM_CaptureClient( @client );
    }
    else if ( score_event == "kill" )
    {
        WF_DM_SnapshotActivePlayers();
    }
}

void WF_DM_OnMatchEnd()
{
    if ( g_wfDmMatchActive )
        WF_DM_WriteMatchLog();
    g_wfDmPostmatchStartedTime = int64( levelTime );
}

void WF_DM_OnThink()
{
    int64 nowLevel = int64( levelTime );

    if ( g_wfDmMatchActive && match.getState() == MATCH_STATE_PLAYTIME )
    {
        if ( nowLevel - g_wfDmLastSnapshotTime >= int64( WF_DM_SNAPSHOT_INTERVAL_MS ) )
        {
            g_wfDmLastSnapshotTime = nowLevel;
            WF_DM_SnapshotActivePlayers();
        }
    }

    if ( g_wfDmReturnTriggered )
        return;

    if ( nowLevel - g_wfDmLastThinkCheckTime < WF_DM_THINK_CHECK_MS )
        return;
    g_wfDmLastThinkCheckTime = nowLevel;

    // 1. Auto-return 10s after postmatch begins.
    if ( match.getState() >= MATCH_STATE_POSTMATCH && g_wfDmPostmatchStartedTime >= 0 )
    {
        if ( nowLevel - g_wfDmPostmatchStartedTime >= WF_DM_POSTMATCH_RETURN_GRACE_MS )
        {
            WF_DM_TriggerAutoReturn( "postmatch complete" );
            return;
        }
    }

    // 2. Auto-return after 60s with 0 human players connected.
    int humanCount = 0;
    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c != null && c.state() >= CS_CONNECTED && !c.isBot() )
            humanCount++;
    }

    if ( humanCount == 0 )
    {
        if ( g_wfDmEmptySinceTime < 0 )
            g_wfDmEmptySinceTime = nowLevel;
        else if ( nowLevel - g_wfDmEmptySinceTime >= WF_DM_EMPTY_RETURN_MS )
            WF_DM_TriggerAutoReturn( "server empty 60s" );
    }
    else
    {
        g_wfDmEmptySinceTime = -1;
    }
}

void WF_DM_OnShutdown()
{
    if ( g_wfDmMatchActive && !g_wfDmMatchWritten )
        WF_DM_WriteMatchLog();
}
