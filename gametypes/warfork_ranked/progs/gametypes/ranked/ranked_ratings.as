/*
Warfork Ranked — In-Game Ratings, Leaderboard Ranks & Post-Match Delta Display
License: MIT

Reads atomic flat files written by `warfork-ranked-sidecar` in `basewf/ranked/`:
  - `ranked/ratings.ver`
  - `ranked/ratings.dat`
  - `ranked/match_result.dat`
and renders Region ratings & ranks on the scoreboard plus Region and Region+Map
ratings, ranks, and post-match deltas in the console.
*/

const String WF_RANKED_RATINGS_VER_FILE = "ranked/ratings.ver";
const String WF_RANKED_RATINGS_DAT_FILE = "ranked/ratings.dat";
const String WF_RANKED_MATCH_RESULT_FILE = "ranked/match_result.dat";

const uint WF_RANKED_RATINGS_CHECK_MS = 2000;
const uint WF_RANKED_RESULT_FAST_CHECK_MS = 250;
const uint WF_RANKED_RESULT_SLOW_CHECK_MS = 2000;
const uint WF_RANKED_RESULT_FAST_WINDOW_MS = 15000;
const uint WF_RANKED_ANNOUNCE_CHECK_MS = 500;
const uint WF_RANKED_PRINT_CHUNK_MAX_BYTES = 800;
const int64 WF_RANKED_MAX_RESULT_AGE_SEC = 120;
const int64 WF_RANKED_MAX_FUTURE_SEC = 300;

class WfRankedRatingEntry
{
    String steamId;
    String mapScope;
    int displayRating;
    int rank;
    bool isProvisional;
    int matchesPlayed;
    int provisionalThreshold;
    float mu;
    float sigma;
    bool hasOpenSkill;
}

class WfRankedAchievementSummary
{
    String steamId;
    int unlockedCount;
    int totalCount;
    String title;
    String recent;
}

class WfRankedXpSummary
{
    String steamId;
    int level;
    int64 totalXp;
    int xpIntoLevel;
    int xpToNextLevel;
    int xpRank;
}

WfRankedRatingEntry[] g_wfRatings;
WfRankedAchievementSummary[] g_wfAchievementSummaries;
WfRankedXpSummary[] g_wfXpSummaries;
String g_wfRatingsVersion = "";
String g_wfRegionLabel = "Region";
String g_wfLastPrintedMatchUuid = "";

int64 g_wfLastRatingsCheckTime = 0;
int64 g_wfLastResultCheckTime = 0;
int64 g_wfLastAnnounceCheckTime = 0;
int64 g_wfMatchEndedLevelTime = -100000;
String[] g_wfAnnouncedClientKey;

// ---------------------------------------------------------------------------
// Initialization & File Loading
// ---------------------------------------------------------------------------

void WF_Ranked_Ratings_Init()
{
    g_wfRatings.resize( 0 );
    g_wfAchievementSummaries.resize( 0 );
    g_wfXpSummaries.resize( 0 );
    g_wfRatingsVersion = "";
    g_wfRegionLabel = "Region";

    Cvar lastUuidCvar( "wf_ranked_last_result_uuid", "", 0 );
    g_wfLastPrintedMatchUuid = lastUuidCvar.string.getToken( 0 );

    g_wfLastRatingsCheckTime = 0;
    g_wfLastResultCheckTime = 0;
    g_wfLastAnnounceCheckTime = 0;
    g_wfMatchEndedLevelTime = -100000;

    g_wfAnnouncedClientKey.resize( maxClients );
    for ( int i = 0; i < maxClients; i++ )
        g_wfAnnouncedClientKey[i] = "";

    G_RegisterCommand( "ratings" );
    G_RegisterCommand( "rank" );
    G_RegisterCommand( "achievements" );
    G_RegisterCommand( "medals" );
    G_RegisterCommand( "xp" );
    G_RegisterCommand( "level" );

    WF_Ranked_ReloadRatingsIfChanged( true );
}

void WF_Ranked_ReloadRatingsIfChanged( bool force )
{
    if ( !G_FileExists( WF_RANKED_RATINGS_DAT_FILE ) )
        return;

    String diskVer = "";
    if ( G_FileExists( WF_RANKED_RATINGS_VER_FILE ) )
    {
        const String @verText = @G_LoadFile( WF_RANKED_RATINGS_VER_FILE );
        if ( @verText != null )
            diskVer = verText.getToken( 0 );
    }

    if ( !force && !diskVer.empty() && diskVer == g_wfRatingsVersion )
        return;

    const String @datText = @G_LoadFile( WF_RANKED_RATINGS_DAT_FILE );
    if ( @datText == null )
        return;

    WfRankedRatingEntry[] nextEntries;
    WfRankedAchievementSummary[] nextSummaries;
    WfRankedXpSummary[] nextXpSummaries;
    String nextVersion = diskVer;
    String nextRegionLabel = "Region";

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
            String tokRegion = line.getToken( 2 );
            if ( !tokVer.empty() )
                nextVersion = tokVer;
            if ( !tokRegion.empty() )
                nextRegionLabel = tokRegion;
        }
        else if ( tag == "P" )
        {
            String tokSid = line.getToken( 1 );
            String tokScope = line.getToken( 2 );
            String tokRating = line.getToken( 3 );
            String tokRank = line.getToken( 4 );
            String tokProv = line.getToken( 5 );
            String tokPlayed = line.getToken( 6 );
            String tokThresh = line.getToken( 7 );

            if ( tokSid.empty() || tokScope.empty() || tokThresh.empty() )
                continue;

            WfRankedRatingEntry entry;
            entry.steamId = tokSid;
            entry.mapScope = tokScope.tolower();
            entry.displayRating = tokRating.toInt();
            entry.rank = tokRank.toInt();
            entry.isProvisional = ( tokProv.toInt() != 0 );
            entry.matchesPlayed = tokPlayed.toInt();
            entry.provisionalThreshold = tokThresh.toInt();

            String tokMu = line.getToken( 8 );
            String tokSigma = line.getToken( 9 );
            if ( !tokMu.empty() && !tokSigma.empty() && tokSigma.toFloat() > 0.0f )
            {
                entry.mu = tokMu.toFloat();
                entry.sigma = tokSigma.toFloat();
                entry.hasOpenSkill = true;
            }
            else
            {
                entry.mu = 25.0f;
                entry.sigma = 25.0f / 3.0f;
                entry.hasOpenSkill = false;
            }

            uint epos = nextEntries.length();
            nextEntries.resize( epos + 1 );
            nextEntries[epos] = entry;
        }
        else if ( tag == "A" )
        {
            String tokSid = line.getToken( 1 );
            String tokUnlocked = line.getToken( 2 );
            String tokTotal = line.getToken( 3 );
            String tokTitle = line.getToken( 4 );
            String tokRecent = line.getToken( 5 );

            if ( tokSid.empty() || tokTotal.empty() )
                continue;

            WfRankedAchievementSummary sum;
            sum.steamId = tokSid;
            sum.unlockedCount = tokUnlocked.toInt();
            sum.totalCount = tokTotal.toInt();
            sum.title = ( tokTitle == "-" ) ? "" : tokTitle;
            sum.recent = ( tokRecent == "-" ) ? "" : tokRecent;
            uint apos = nextSummaries.length();
            nextSummaries.resize( apos + 1 );
            nextSummaries[apos] = sum;
        }
        else if ( tag == "X" )
        {
            String tokSid = line.getToken( 1 );
            String tokLevel = line.getToken( 2 );
            String tokTotal = line.getToken( 3 );
            String tokInto = line.getToken( 4 );
            String tokNext = line.getToken( 5 );
            String tokRank = line.getToken( 6 );

            if ( tokSid.empty() || tokNext.empty() )
                continue;

            WfRankedXpSummary xpSum;
            xpSum.steamId = tokSid;
            xpSum.level = tokLevel.toInt();
            xpSum.totalXp = WF_Ranked_ParseInt64( tokTotal );
            xpSum.xpIntoLevel = tokInto.toInt();
            xpSum.xpToNextLevel = tokNext.toInt();
            xpSum.xpRank = tokRank.toInt();
            uint xpos = nextXpSummaries.length();
            nextXpSummaries.resize( xpos + 1 );
            nextXpSummaries[xpos] = xpSum;
        }
    }

    g_wfRatings = nextEntries;
    g_wfAchievementSummaries = nextSummaries;
    g_wfXpSummaries = nextXpSummaries;
    if ( !nextVersion.empty() )
        g_wfRatingsVersion = nextVersion;
    if ( !nextRegionLabel.empty() )
        g_wfRegionLabel = nextRegionLabel;
}

WfRankedRatingEntry @WF_Ranked_LookupRating( const String &in steamId, const String &in mapScope )
{
    if ( steamId.empty() )
        return null;

    String scopeLower = mapScope.tolower();
    uint count = g_wfRatings.length();
    for ( uint i = 0; i < count; i++ )
    {
        if ( g_wfRatings[i].steamId == steamId && g_wfRatings[i].mapScope == scopeLower )
            return @g_wfRatings[i];
    }
    return null;
}

WfRankedAchievementSummary @WF_Ranked_LookupAchievementSummary( const String &in steamId )
{
    if ( steamId.empty() )
        return null;

    uint count = g_wfAchievementSummaries.length();
    for ( uint i = 0; i < count; i++ )
    {
        if ( g_wfAchievementSummaries[i].steamId == steamId )
            return @g_wfAchievementSummaries[i];
    }
    return null;
}

WfRankedXpSummary @WF_Ranked_LookupXpSummary( const String &in steamId )
{
    if ( steamId.empty() )
        return null;

    uint count = g_wfXpSummaries.length();
    for ( uint i = 0; i < count; i++ )
    {
        if ( g_wfXpSummaries[i].steamId == steamId )
            return @g_wfXpSummaries[i];
    }
    return null;
}

// ---------------------------------------------------------------------------
// Scoreboard & Console Formatting
// ---------------------------------------------------------------------------

// Never returns empty or whitespace so `&p` scoreboard tokens never shift.
String WF_Ranked_FormatScoreboardCell( Client @client )
{
    if ( @client == null || client.isBot() )
        return "-";

    String steamId = WF_Ranked_ExtractSteamId( @client );
    if ( steamId.empty() )
        return "-";

    WfRankedRatingEntry @entry = @WF_Ranked_LookupRating( steamId, "all" );
    if ( @entry == null )
        return "-";

    if ( entry.isProvisional )
        return "" + entry.displayRating + "/P";

    if ( entry.rank > 0 )
        return "" + entry.displayRating + "/#" + entry.rank;

    return "" + entry.displayRating;
}

String WF_Ranked_FormatConsoleRating( WfRankedRatingEntry @entry, bool isBot )
{
    if ( isBot )
        return "^9Bot^7";

    if ( @entry == null )
        return "^9Unrated^7";

    if ( entry.isProvisional )
        return "^3" + entry.displayRating + " ^9(Provisional " + entry.matchesPlayed + "/" + entry.provisionalThreshold + ")^7";

    if ( entry.rank > 0 )
        return "^2" + entry.displayRating + " ^5(#" + entry.rank + ")^7";

    return "^2" + entry.displayRating + "^7";
}

String WF_Ranked_FormatClientLine( Client @client, const String &in mapName )
{
    String steamId = client.isBot() ? "" : WF_Ranked_ExtractSteamId( @client );
    WfRankedRatingEntry @reg = @WF_Ranked_LookupRating( steamId, "all" );
    WfRankedRatingEntry @mp = @WF_Ranked_LookupRating( steamId, mapName );
    WfRankedAchievementSummary @ach = @WF_Ranked_LookupAchievementSummary( steamId );
    WfRankedXpSummary @xp = @WF_Ranked_LookupXpSummary( steamId );
    String levelBadge = ( @xp != null && xp.level > 0 ) ? ( " ^7[Lv." + xp.level + "]^7" ) : "";
    String titleBadge = ( @ach != null && !ach.title.empty() ) ? ( " ^3[" + ach.title + "]^7" ) : "";

    return client.name + "^7" + levelBadge + titleBadge + " - " + g_wfRegionLabel + ": "
        + WF_Ranked_FormatConsoleRating( @reg, client.isBot() )
        + " | " + mapName + ": "
        + WF_Ranked_FormatConsoleRating( @mp, client.isBot() );
}

// ---------------------------------------------------------------------------
// Console Commands (`ratings` / `rank`) & Live Callouts
// ---------------------------------------------------------------------------

// Splits multi-line console output on `\n` boundaries so every `G_PrintMsg`
// stays safely below Qfusion's 1024-byte `MAX_STRING_CHARS` (`pr "..."`) buffer.
void WF_Ranked_PrintChunked( Entity @ent, const String &in text )
{
    uint totalLen = text.len();
    if ( totalLen == 0 )
        return;

    if ( totalLen <= WF_RANKED_PRINT_CHUNK_MAX_BYTES )
    {
        G_PrintMsg( ent, text );
        return;
    }

    String chunk = "";
    uint pos = 0;
    while ( pos < totalLen )
    {
        uint nl = pos;
        while ( nl < totalLen && text[nl] != 10 ) // '\n'
            nl++;

        uint segEnd = ( nl < totalLen ) ? ( nl + 1 ) : totalLen;
        uint segLen = segEnd - pos;
        String seg = text.substr( pos, segLen );
        pos = segEnd;

        if ( !chunk.empty() && chunk.len() + segLen > WF_RANKED_PRINT_CHUNK_MAX_BYTES )
        {
            G_PrintMsg( ent, chunk );
            chunk = "";
        }

        while ( seg.len() > WF_RANKED_PRINT_CHUNK_MAX_BYTES )
        {
            String head = WF_Ranked_TruncateUtf8( seg, WF_RANKED_PRINT_CHUNK_MAX_BYTES );
            uint headLen = head.len();
            if ( headLen == 0 )
            {
                head = seg.substr( 0, WF_RANKED_PRINT_CHUNK_MAX_BYTES );
                headLen = head.len();
            }
            G_PrintMsg( ent, head );
            seg = seg.substr( headLen, seg.len() - headLen );
        }

        chunk += seg;
    }

    if ( !chunk.empty() )
        G_PrintMsg( ent, chunk );
}

void WF_Ranked_OnRatingsCommand( Client @client )
{
    if ( @client == null )
        return;

    WF_Ranked_ReloadRatingsIfChanged( false );
    String mapName = WF_Ranked_GetMapName();

    String msg = "\n^5[Warfork Ranked]^7 Player Ratings (^3" + g_wfRegionLabel + "^7 | Map: ^3" + mapName + "^7)\n";
    msg += "^9------------------------------------------------------------^7\n";

    String duelists = "";
    String specs = "";

    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c == null || c.state() < CS_SPAWNED )
            continue;

        Entity @ent = @c.getEnt();
        if ( @ent == null )
            continue;

        String line = "  " + WF_Ranked_FormatClientLine( @c, mapName ) + "\n";
        if ( ent.team == TEAM_ALPHA || ent.team == TEAM_BETA )
            duelists += line;
        else
            specs += line;
    }

    if ( !duelists.empty() )
        msg += "^3Duelists:^7\n" + duelists;
    if ( !specs.empty() )
        msg += "^9Spectators / Challengers:^7\n" + specs;
    if ( duelists.empty() && specs.empty() )
        msg += "  ^9No players connected.^7\n";

    msg += "^9------------------------------------------------------------^7\n";
    WF_Ranked_PrintChunked( client.getEnt(), msg );
}

void WF_Ranked_OnAchievementsCommand( Client @client )
{
    if ( @client == null )
        return;

    WF_Ranked_ReloadRatingsIfChanged( false );
    String msg = "\n^5[Warfork Ranked]^7 Player Achievements\n";
    msg += "^9------------------------------------------------------------^7\n";

    bool hasPlayers = false;
    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c == null || c.state() < CS_SPAWNED || c.isBot() )
            continue;

        hasPlayers = true;
        String steamId = WF_Ranked_ExtractSteamId( @c );
        WfRankedAchievementSummary @sum = @WF_Ranked_LookupAchievementSummary( steamId );
        if ( @sum == null || sum.totalCount <= 0 )
        {
            msg += "  " + c.name + "^7 - ^90 unlocked^7\n";
            continue;
        }

        String titleTag = !sum.title.empty() ? ( " ^3[" + sum.title + "]^7" ) : "";
        String recentTag = !sum.recent.empty() ? ( " ^9(Recent: ^7" + sum.recent + "^9)^7" ) : "";
        msg += "  " + c.name + "^7" + titleTag + " - ^2" + sum.unlockedCount + "/" + sum.totalCount + "^7" + recentTag + "\n";
    }

    if ( !hasPlayers )
        msg += "  ^9No human players connected.^7\n";

    msg += "^9------------------------------------------------------------^7\n";
    WF_Ranked_PrintChunked( client.getEnt(), msg );
}

void WF_Ranked_OnXpCommand( Client @client )
{
    if ( @client == null )
        return;

    WF_Ranked_ReloadRatingsIfChanged( false );
    String msg = "\n^5[Warfork Ranked]^7 Player Experience & Levels\n";
    msg += "^9------------------------------------------------------------^7\n";

    bool hasPlayers = false;
    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c == null || c.state() < CS_SPAWNED || c.isBot() )
            continue;

        hasPlayers = true;
        String steamId = WF_Ranked_ExtractSteamId( @c );
        WfRankedXpSummary @xp = @WF_Ranked_LookupXpSummary( steamId );
        if ( @xp == null || xp.level <= 0 )
        {
            msg += "  " + c.name + "^7 - ^7Lv.1^7 | ^90 XP^7 ^9(0/250 XP)^7\n";
            continue;
        }

        String rankTag = ( xp.xpRank > 0 ) ? ( " | Global Rank: ^5#" + xp.xpRank + "^7" ) : "";
        msg += "  " + c.name + "^7 - ^7Lv." + xp.level + "^7 | ^2" + xp.totalXp + " XP^7 ^9(" + xp.xpIntoLevel + "/" + xp.xpToNextLevel + " XP)^7" + rankTag + "\n";
    }

    if ( !hasPlayers )
        msg += "  ^9No human players connected.^7\n";

    msg += "^9------------------------------------------------------------^7\n";
    WF_Ranked_PrintChunked( client.getEnt(), msg );
}

void WF_Ranked_ClearClientAnnouncement( Client @client )
{
    if ( @client == null )
        return;

    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    int cnum = ent.playerNum;
    if ( cnum >= 0 && uint( cnum ) < g_wfAnnouncedClientKey.length() )
        g_wfAnnouncedClientKey[cnum] = "";
}

void WF_Ranked_AnnounceClientIfNew( Client @client )
{
    if ( @client == null || client.isBot() || client.state() < CS_SPAWNED )
        return;

    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    int cnum = ent.playerNum;
    if ( cnum < 0 || uint( cnum ) >= g_wfAnnouncedClientKey.length() )
        return;

    String steamId = WF_Ranked_ExtractSteamId( @client );
    String key = steamId.empty() ? "unverified" : steamId;
    if ( g_wfAnnouncedClientKey[cnum] == key )
        return;

    g_wfAnnouncedClientKey[cnum] = key;
    WF_Ranked_ReloadRatingsIfChanged( false );
    String mapName = WF_Ranked_GetMapName();

    WF_Ranked_PrintChunked( null, "^5[Warfork Ranked]^7 " + WF_Ranked_FormatClientLine( @client, mapName ) + "\n" );
}

void WF_Ranked_CheckClientAnnouncements()
{
    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c == null || c.state() < CS_SPAWNED )
        {
            if ( uint( i ) < g_wfAnnouncedClientKey.length() )
                g_wfAnnouncedClientKey[i] = "";
            continue;
        }

        WF_Ranked_AnnounceClientIfNew( @c );
    }
}

float WF_Ratings_Sqrt( float x )
{
    if ( x <= 0.0f )
        return 0.0f;
    float y = ( x > 1.0f ) ? x : 1.0f;
    for ( int i = 0; i < 14; i++ )
        y = 0.5f * ( y + x / y );
    return y;
}

// Evaluates exp(-y) for y >= 0 using Taylor series at u = y/64 squared 6 times.
float WF_Ratings_ExpNeg( float y )
{
    if ( y <= 0.0f )
        return 1.0f;
    if ( y >= 40.0f )
        return 0.0f;
    float u = y / 64.0f;
    float u2 = u * u;
    float u3 = u2 * u;
    float u4 = u3 * u;
    float u5 = u4 * u;
    float term = 1.0f - u + ( u2 * 0.5f ) - ( u3 / 6.0f ) + ( u4 / 24.0f ) - ( u5 / 120.0f );
    if ( term < 0.0f )
        return 0.0f;
    for ( int k = 0; k < 6; k++ )
        term = term * term;
    return term;
}

float WF_Ratings_NormalCdf( float z )
{
    float absZ = ( z < 0.0f ) ? -z : z;
    float x = absZ / 1.41421356f;
    float t = 1.0f / ( 1.0f + 0.3275911f * x );
    float poly = t * ( 0.254829592f + t * ( -0.284496736f + t * ( 1.421413741f + t * ( -1.453152027f + t * 1.061405429f ) ) ) );
    float erfVal = 1.0f - poly * WF_Ratings_ExpNeg( x * x );
    float cdf = 0.5f * ( 1.0f + ( ( z >= 0.0f ) ? erfVal : -erfVal ) );
    if ( cdf < 0.0f )
        return 0.0f;
    if ( cdf > 1.0f )
        return 1.0f;
    return cdf;
}

// Mirrors OpenSkill Plackett-Luce `predictWin([[a], [b]])` with BETA = 25/6.
int WF_Ratings_PredictWinPct( float muA, float sigmaA, float muB, float sigmaB )
{
    float beta = 25.0f / 6.0f;
    float denom = WF_Ratings_Sqrt( 2.0f * beta * beta + sigmaA * sigmaA + sigmaB * sigmaB );
    float pA = ( denom > 0.0f ) ? WF_Ratings_NormalCdf( ( muA - muB ) / denom ) : 0.5f;
    int pctA = int( pA * 100.0f + 0.5f );
    if ( pctA < 1 )
        pctA = 1;
    if ( pctA > 99 )
        pctA = 99;
    return pctA;
}

void WF_Ranked_AnnounceMatchStart()
{
    WF_Ranked_ReloadRatingsIfChanged( false );
    String mapName = WF_Ranked_GetMapName();

    Team @alpha = @G_GetTeam( TEAM_ALPHA );
    Team @beta = @G_GetTeam( TEAM_BETA );
    Entity @entA = ( @alpha != null ) ? @alpha.ent( 0 ) : null;
    Entity @entB = ( @beta != null ) ? @beta.ent( 0 ) : null;

    if ( @entA == null || @entA.client == null || @entB == null || @entB.client == null )
        return;

    String oddsSuffix = "";
    if ( !entA.client.isBot() && !entB.client.isBot() )
    {
        String sidA = WF_Ranked_ExtractSteamId( @entA.client );
        String sidB = WF_Ranked_ExtractSteamId( @entB.client );
        if ( !sidA.empty() && !sidB.empty() )
        {
            WfRankedRatingEntry @regA = @WF_Ranked_LookupRating( sidA, "all" );
            WfRankedRatingEntry @regB = @WF_Ranked_LookupRating( sidB, "all" );
            float muA = ( @regA != null ) ? regA.mu : 25.0f;
            float sigmaA = ( @regA != null ) ? regA.sigma : ( 25.0f / 3.0f );
            float muB = ( @regB != null ) ? regB.mu : 25.0f;
            float sigmaB = ( @regB != null ) ? regB.sigma : ( 25.0f / 3.0f );
            int pctA = WF_Ratings_PredictWinPct( muA, sigmaA, muB, sigmaB );
            int pctB = 100 - pctA;
            oddsSuffix = " | Win Odds: " + entA.client.name + "^7 ^2" + pctA + "%^7 vs " + entB.client.name + "^7 ^3" + pctB + "%^7";
        }
    }

    String msg = "^5[Warfork Ranked]^7 Duel Matchup (^3" + g_wfRegionLabel + "^7 - ^3" + mapName + "^7)" + oddsSuffix + "\n";
    msg += "  " + WF_Ranked_FormatClientLine( @entA.client, mapName ) + "\n";
    msg += "  " + WF_Ranked_FormatClientLine( @entB.client, mapName ) + "\n";
    WF_Ranked_PrintChunked( null, msg );
}

// ---------------------------------------------------------------------------
// Post-Match Delta Polling & Formatting
// ---------------------------------------------------------------------------

String WF_Ranked_FormatDeltaSigned( int delta )
{
    if ( delta > 0 )
        return "^2+" + delta + "^7";
    if ( delta < 0 )
        return "^1" + delta + "^7";
    return "^90^7";
}

String WF_Ranked_FormatRankTransition( int rankBefore, int rankAfter, bool wasProv, bool isProv, int playedAfter, int thresh )
{
    if ( isProv )
        return "^9Prov (" + playedAfter + "/" + thresh + ")^7";

    if ( wasProv && rankAfter > 0 )
        return "^9Prov^7 -> ^2#" + rankAfter + "^7 (^2Calibrated!^7)";

    if ( rankBefore > 0 && rankAfter > 0 )
    {
        int diff = rankBefore - rankAfter;
        String diffStr = diff > 0 ? ( "^2+" + diff ) : ( diff < 0 ? ( "^1" + diff ) : "^9=" );
        return "^5#" + rankBefore + "^7 -> ^5#" + rankAfter + "^7 (" + diffStr + "^7)";
    }

    if ( rankAfter > 0 )
        return "^5#" + rankAfter + "^7";

    return "^9-^7";
}

String WF_Ranked_HumanUnrankedReason( const String &in reason )
{
    if ( reason == "too_short" )
        return "too short";
    if ( reason == "bot_present" )
        return "bot present";
    if ( reason == "missing_steam_id" )
        return "unverified SteamID";
    if ( reason == "invalid_team_size" )
        return "invalid team size";
    if ( reason == "duplicate_steam_id" )
        return "duplicate SteamID";
    if ( reason == "unsupported_gametype" )
        return "unsupported gametype";
    if ( reason == "non_standard_timelimit" )
        return "non-10-min timelimit";
    return reason;
}

String WF_Ranked_FormatScopeDeltaLine(
    const String &in label,
    int beforeVal,
    int afterVal,
    int deltaVal,
    int rankBefore,
    int rankAfter,
    bool wasProv,
    bool isProv,
    int playedAfter,
    int thresh )
{
    return "    " + label + ": ^7" + beforeVal + " -> " + afterVal
        + " (" + WF_Ranked_FormatDeltaSigned( deltaVal ) + ") | Rank: "
        + WF_Ranked_FormatRankTransition( rankBefore, rankAfter, wasProv, isProv, playedAfter, thresh ) + "\n";
}

String WF_Ranked_FormatTierTag( const String &in tier )
{
    if ( tier == "diamond" )
        return "^5[DIAMOND]^7";
    if ( tier == "gold" )
        return "^3[GOLD]^7";
    if ( tier == "silver" )
        return "^7[SILVER]^7";
    if ( tier == "secret" )
        return "^6[SECRET]^7";
    return "^8[BRONZE]^7";
}

void WF_Ranked_PollMatchResult()
{
    if ( !G_FileExists( WF_RANKED_MATCH_RESULT_FILE ) )
        return;

    const String @text = @G_LoadFile( WF_RANKED_MATCH_RESULT_FILE );
    if ( @text == null )
        return;

    uint cursor = 0;
    uint nextCursor = 0;
    String headerLine;
    if ( !WF_Ranked_NextLine( text, cursor, nextCursor, headerLine ) )
        return;
    cursor = nextCursor;

    String tag = headerLine.getToken( 0 );
    if ( tag != "RESULT" )
        return;

    String matchUuid = headerLine.getToken( 1 );
    String tokTs = headerLine.getToken( 2 );
    String regionLabel = headerLine.getToken( 3 );
    String mapSlug = headerLine.getToken( 4 );
    String tokRanked = headerLine.getToken( 5 );
    String reason = headerLine.getToken( 6 );

    if ( matchUuid.empty() || tokTs.empty() )
        return;

    if ( matchUuid == g_wfLastPrintedMatchUuid )
        return;

    int64 resultTs = WF_Ranked_ParseInt64( tokTs );
    if ( resultTs <= 0 )
        return;
    if ( localTime - resultTs > WF_RANKED_MAX_RESULT_AGE_SEC )
        return;
    if ( resultTs - localTime > WF_RANKED_MAX_FUTURE_SEC )
        return;

    g_wfLastPrintedMatchUuid = matchUuid;
    Cvar lastUuidCvar( "wf_ranked_last_result_uuid", "", 0 );
    lastUuidCvar.set( matchUuid );

    WF_Ranked_ReloadRatingsIfChanged( true );

    bool isRanked = ( tokRanked.toInt() != 0 );
    if ( !isRanked )
    {
        String humanReason = WF_Ranked_HumanUnrankedReason( reason );
        WF_Ranked_PrintChunked( null, "^5[Warfork Ranked]^7 Unranked match (^3" + humanReason + "^7) - ratings unchanged\n" );
        return;
    }

    String msg = "\n^5[Warfork Ranked]^7 Match Result (^3" + regionLabel + "^7 - ^3" + mapSlug + "^7)\n";
    String achMsg = "";
    String xpMsg = "";

    String line;
    while ( WF_Ranked_NextLine( text, cursor, nextCursor, line ) )
    {
        cursor = nextCursor;
        String pTag = line.getToken( 0 );
        if ( pTag.empty() )
            continue;

        if ( pTag == "ACHIEVEMENT" )
        {
            String achSid = line.getToken( 1 );
            String achRawName = line.getToken( 2 );
            String achTier = line.getToken( 3 );
            String achName = line.getToken( 4 );
            String achDetail = line.getToken( 5 );

            if ( achSid.empty() || achName.empty() )
                continue;

            String detailPart = ( achDetail.empty() || achDetail == "-" ) ? "" : ( " - ^9" + achDetail + "^7" );
            achMsg += "  * " + achRawName + "^7 unlocked " + WF_Ranked_FormatTierTag( achTier ) + " ^3" + achName + "^7" + detailPart + "\n";
            continue;
        }

        if ( pTag == "XP" )
        {
            String xpSid = line.getToken( 1 );
            String xpRawName = line.getToken( 2 );
            String tokXpGained = line.getToken( 3 );
            String tokLevelBefore = line.getToken( 4 );
            String tokLevelAfter = line.getToken( 5 );
            String tokTotalXpAfter = line.getToken( 6 );
            String xpSummary = line.getToken( 7 );

            if ( xpSid.empty() || tokTotalXpAfter.empty() )
                continue;

            int xpGained = tokXpGained.toInt();
            int levelBefore = tokLevelBefore.toInt();
            int levelAfter = tokLevelAfter.toInt();

            if ( xpGained > 0 )
            {
                String summaryPart = ( xpSummary.empty() || xpSummary == "-" ) ? "" : ( " - ^9" + xpSummary + "^7" );
                xpMsg += "  " + xpRawName + "^7: ^2+" + xpGained + " XP^7 (^5Lv." + levelAfter + "^7)" + summaryPart + "\n";
            }
            else
            {
                xpMsg += "  " + xpRawName + "^7: ^90 match XP (forfeit)^7\n";
            }

            if ( levelAfter > levelBefore )
                xpMsg += "  ^3LEVEL UP!^7 " + xpRawName + "^7 reached ^3Level " + levelAfter + "^7 (Lv." + levelBefore + " -> Lv." + levelAfter + ")\n";
            continue;
        }

        if ( pTag != "PLAYER" )
            continue;

        String tokMapThresh = line.getToken( 22 );
        if ( tokMapThresh.empty() )
            continue;

        String rawName = line.getToken( 2 );
        int regBefore = line.getToken( 4 ).toInt();
        int regAfter = line.getToken( 5 ).toInt();
        int regDelta = line.getToken( 6 ).toInt();
        int regRankBefore = line.getToken( 7 ).toInt();
        int regRankAfter = line.getToken( 8 ).toInt();
        bool regWasProv = ( line.getToken( 9 ).toInt() != 0 );
        bool regIsProv = ( line.getToken( 10 ).toInt() != 0 );
        int regPlayedAfter = line.getToken( 11 ).toInt();
        int regThresh = line.getToken( 12 ).toInt();

        bool hasMap = ( line.getToken( 13 ).toInt() != 0 );
        int mapBefore = line.getToken( 14 ).toInt();
        int mapAfter = line.getToken( 15 ).toInt();
        int mapDelta = line.getToken( 16 ).toInt();
        int mapRankBefore = line.getToken( 17 ).toInt();
        int mapRankAfter = line.getToken( 18 ).toInt();
        bool mapWasProv = ( line.getToken( 19 ).toInt() != 0 );
        bool mapIsProv = ( line.getToken( 20 ).toInt() != 0 );
        int mapPlayedAfter = line.getToken( 21 ).toInt();
        int mapThresh = tokMapThresh.toInt();

        msg += "  " + rawName + "^7:\n";
        msg += WF_Ranked_FormatScopeDeltaLine(
            regionLabel,
            regBefore,
            regAfter,
            regDelta,
            regRankBefore,
            regRankAfter,
            regWasProv,
            regIsProv,
            regPlayedAfter,
            regThresh
        );

        if ( hasMap )
        {
            msg += WF_Ranked_FormatScopeDeltaLine(
                mapSlug,
                mapBefore,
                mapAfter,
                mapDelta,
                mapRankBefore,
                mapRankAfter,
                mapWasProv,
                mapIsProv,
                mapPlayedAfter,
                mapThresh
            );
        }
    }

    if ( !achMsg.empty() )
        msg += "^5[Warfork Ranked]^7 Achievements Unlocked!\n" + achMsg;

    if ( !xpMsg.empty() )
        msg += "^5[Warfork Ranked]^7 Experience Earned\n" + xpMsg;

    WF_Ranked_PrintChunked( null, msg );
}

// ---------------------------------------------------------------------------
// Lifecycle Hooks
// ---------------------------------------------------------------------------

void WF_Ranked_Ratings_OnMatchEnd()
{
    g_wfMatchEndedLevelTime = levelTime;
    g_wfLastResultCheckTime = 0;
}

void WF_Ranked_Ratings_OnThink()
{
    int state = match.getState();

    if ( ( state != MATCH_STATE_PLAYTIME || g_wfRatingsVersion.empty() )
        && levelTime - g_wfLastRatingsCheckTime >= int64( WF_RANKED_RATINGS_CHECK_MS ) )
    {
        g_wfLastRatingsCheckTime = levelTime;
        WF_Ranked_ReloadRatingsIfChanged( false );
    }

    bool inPostmatchWindow = ( state >= MATCH_STATE_POSTMATCH )
        || ( levelTime - g_wfMatchEndedLevelTime <= int64( WF_RANKED_RESULT_FAST_WINDOW_MS ) );

    if ( state != MATCH_STATE_PLAYTIME )
    {
        uint resultInterval = inPostmatchWindow ? WF_RANKED_RESULT_FAST_CHECK_MS : WF_RANKED_RESULT_SLOW_CHECK_MS;
        if ( levelTime - g_wfLastResultCheckTime >= int64( resultInterval ) )
        {
            g_wfLastResultCheckTime = levelTime;
            WF_Ranked_PollMatchResult();
        }
    }

    if ( levelTime - g_wfLastAnnounceCheckTime >= int64( WF_RANKED_ANNOUNCE_CHECK_MS ) )
    {
        g_wfLastAnnounceCheckTime = levelTime;
        WF_Ranked_CheckClientAnnouncements();
    }
}
