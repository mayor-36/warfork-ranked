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
}

class WfRankedAchievementSummary
{
    String steamId;
    int unlockedCount;
    int totalCount;
    String title;
    String recent;
}

WfRankedRatingEntry[] g_wfRatings;
WfRankedAchievementSummary[] g_wfAchievementSummaries;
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
    String nextVersion = diskVer;
    String nextRegionLabel = "Region";

    int idx = 0;
    while ( true )
    {
        String tag = datText.getToken( idx );
        if ( tag.empty() )
            break;

        if ( tag == "VERSION" )
        {
            String tokVer = datText.getToken( idx + 1 );
            String tokRegion = datText.getToken( idx + 2 );
            idx += 3;
            if ( !tokVer.empty() )
                nextVersion = tokVer;
            if ( !tokRegion.empty() )
                nextRegionLabel = tokRegion;
        }
        else if ( tag == "P" )
        {
            String tokSid = datText.getToken( idx + 1 );
            String tokScope = datText.getToken( idx + 2 );
            String tokRating = datText.getToken( idx + 3 );
            String tokRank = datText.getToken( idx + 4 );
            String tokProv = datText.getToken( idx + 5 );
            String tokPlayed = datText.getToken( idx + 6 );
            String tokThresh = datText.getToken( idx + 7 );
            idx += 8;

            if ( tokSid.empty() || tokScope.empty() || tokThresh.empty() )
                break;

            WfRankedRatingEntry entry;
            entry.steamId = tokSid;
            entry.mapScope = tokScope.tolower();
            entry.displayRating = tokRating.toInt();
            entry.rank = tokRank.toInt();
            entry.isProvisional = ( tokProv.toInt() != 0 );
            entry.matchesPlayed = tokPlayed.toInt();
            entry.provisionalThreshold = tokThresh.toInt();
            uint pos = nextEntries.length();
            nextEntries.resize( pos + 1 );
            nextEntries[pos] = entry;
        }
        else if ( tag == "A" )
        {
            String tokSid = datText.getToken( idx + 1 );
            String tokUnlocked = datText.getToken( idx + 2 );
            String tokTotal = datText.getToken( idx + 3 );
            String tokTitle = datText.getToken( idx + 4 );
            String tokRecent = datText.getToken( idx + 5 );
            idx += 6;

            if ( tokSid.empty() || tokTotal.empty() )
                break;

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
        else
        {
            idx += 1;
        }
    }

    g_wfRatings = nextEntries;
    g_wfAchievementSummaries = nextSummaries;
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
    String titleBadge = ( @ach != null && !ach.title.empty() ) ? ( " ^3[" + ach.title + "]^7" ) : "";

    return client.name + "^7" + titleBadge + " - " + g_wfRegionLabel + ": "
        + WF_Ranked_FormatConsoleRating( @reg, client.isBot() )
        + " | " + mapName + ": "
        + WF_Ranked_FormatConsoleRating( @mp, client.isBot() );
}

// ---------------------------------------------------------------------------
// Console Commands (`ratings` / `rank`) & Live Callouts
// ---------------------------------------------------------------------------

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
    G_PrintMsg( client.getEnt(), msg );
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
    G_PrintMsg( client.getEnt(), msg );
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
    String key = steamId.empty() ? ( "unverified:" + client.name ) : steamId;
    if ( g_wfAnnouncedClientKey[cnum] == key )
        return;

    g_wfAnnouncedClientKey[cnum] = key;
    WF_Ranked_ReloadRatingsIfChanged( false );
    String mapName = WF_Ranked_GetMapName();

    G_PrintMsg( null, "^5[Warfork Ranked]^7 " + WF_Ranked_FormatClientLine( @client, mapName ) + "\n" );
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

    String msg = "^5[Warfork Ranked]^7 Duel Matchup (^3" + g_wfRegionLabel + "^7 - ^3" + mapName + "^7)\n";
    msg += "  " + WF_Ranked_FormatClientLine( @entA.client, mapName ) + "\n";
    msg += "  " + WF_Ranked_FormatClientLine( @entB.client, mapName ) + "\n";
    G_PrintMsg( null, msg );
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

    String tag = text.getToken( 0 );
    if ( tag != "RESULT" )
        return;

    String matchUuid = text.getToken( 1 );
    String tokTs = text.getToken( 2 );
    String regionLabel = text.getToken( 3 );
    String mapSlug = text.getToken( 4 );
    String tokRanked = text.getToken( 5 );
    String reason = text.getToken( 6 );

    if ( matchUuid.empty() || tokTs.empty() )
        return;

    if ( matchUuid == g_wfLastPrintedMatchUuid )
        return;

    int64 resultTs = int64( tokTs.toInt() );
    if ( resultTs <= 0 )
        return;
    if ( localTime - resultTs > WF_RANKED_MAX_RESULT_AGE_SEC )
        return;
    if ( resultTs - localTime > WF_RANKED_MAX_FUTURE_SEC )
        return;

    g_wfLastPrintedMatchUuid = matchUuid;
    String safeUuid = WF_Ranked_SanitizeFileToken( matchUuid );
    G_CmdExecute( "set wf_ranked_last_result_uuid \"" + safeUuid + "\"" );

    WF_Ranked_ReloadRatingsIfChanged( true );

    bool isRanked = ( tokRanked.toInt() != 0 );
    if ( !isRanked )
    {
        String humanReason = WF_Ranked_HumanUnrankedReason( reason );
        G_PrintMsg( null, "^5[Warfork Ranked]^7 Unranked match (^3" + humanReason + "^7) - ratings unchanged\n" );
        return;
    }

    String msg = "\n^5[Warfork Ranked]^7 Match Result (^3" + regionLabel + "^7 - ^3" + mapSlug + "^7)\n";
    String achMsg = "";

    int idx = 7;
    while ( true )
    {
        String pTag = text.getToken( idx );
        if ( pTag.empty() )
            break;

        if ( pTag == "ACHIEVEMENT" )
        {
            String achSid = text.getToken( idx + 1 );
            String achRawName = text.getToken( idx + 2 );
            String achTier = text.getToken( idx + 3 );
            String achName = text.getToken( idx + 4 );
            String achDetail = text.getToken( idx + 5 );
            idx += 6;

            if ( achSid.empty() || achName.empty() )
                break;

            String detailPart = ( achDetail.empty() || achDetail == "-" ) ? "" : ( " - ^9" + achDetail + "^7" );
            achMsg += "  * " + achRawName + "^7 unlocked " + WF_Ranked_FormatTierTag( achTier ) + " ^3" + achName + "^7" + detailPart + "\n";
            continue;
        }

        if ( pTag != "PLAYER" )
        {
            idx += 1;
            continue;
        }

        String rawName = text.getToken( idx + 2 );
        int regBefore = text.getToken( idx + 4 ).toInt();
        int regAfter = text.getToken( idx + 5 ).toInt();
        int regDelta = text.getToken( idx + 6 ).toInt();
        int regRankBefore = text.getToken( idx + 7 ).toInt();
        int regRankAfter = text.getToken( idx + 8 ).toInt();
        bool regWasProv = ( text.getToken( idx + 9 ).toInt() != 0 );
        bool regIsProv = ( text.getToken( idx + 10 ).toInt() != 0 );
        int regPlayedAfter = text.getToken( idx + 11 ).toInt();
        int regThresh = text.getToken( idx + 12 ).toInt();

        bool hasMap = ( text.getToken( idx + 13 ).toInt() != 0 );
        int mapBefore = text.getToken( idx + 14 ).toInt();
        int mapAfter = text.getToken( idx + 15 ).toInt();
        int mapDelta = text.getToken( idx + 16 ).toInt();
        int mapRankBefore = text.getToken( idx + 17 ).toInt();
        int mapRankAfter = text.getToken( idx + 18 ).toInt();
        bool mapWasProv = ( text.getToken( idx + 19 ).toInt() != 0 );
        bool mapIsProv = ( text.getToken( idx + 20 ).toInt() != 0 );
        int mapPlayedAfter = text.getToken( idx + 21 ).toInt();
        String tokMapThresh = text.getToken( idx + 22 );
        int mapThresh = tokMapThresh.toInt();
        idx += 23;

        if ( tokMapThresh.empty() )
            break;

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

    G_PrintMsg( null, msg );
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
    if ( levelTime - g_wfLastRatingsCheckTime >= int64( WF_RANKED_RATINGS_CHECK_MS ) )
    {
        g_wfLastRatingsCheckTime = levelTime;
        WF_Ranked_ReloadRatingsIfChanged( false );
    }

    int state = match.getState();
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
