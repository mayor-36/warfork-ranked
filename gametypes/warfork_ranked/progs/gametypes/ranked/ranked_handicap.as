/*
Warfork Ranked — Handicap Blocking (AngelScript)
License: MIT

Inspects `client.getUserInfoKey("handicap").toInt()` on `GT_PlayerRespawn`
and `GT_ScoreEvent("userinfochanged")`. If `1..90`, defers moving the player
to `TEAM_SPECTATOR` on the next `OnThink()` frame (never re-entrantly inside
the callback) with a clear console and centerprint message instructing `handicap 0`.
*/

const int64 WF_RANKED_HANDICAP_WARN_COOLDOWN_MS = 1500;

bool[] g_wfHandicapPendingMove;
int64[] g_wfHandicapLastWarnTime;

void WF_Ranked_Handicap_ResetSlots()
{
    g_wfHandicapPendingMove.resize( maxClients );
    g_wfHandicapLastWarnTime.resize( maxClients );
    for ( int i = 0; i < maxClients; i++ )
    {
        g_wfHandicapPendingMove[uint( i )] = false;
        g_wfHandicapLastWarnTime[uint( i )] = -10000;
    }
}

void WF_Ranked_Handicap_Init()
{
    WF_Ranked_Handicap_ResetSlots();
}

void WF_Ranked_Handicap_OnSpawnGametype()
{
    WF_Ranked_Handicap_ResetSlots();
}

bool WF_Handicap_IsDisallowed( Client @client )
{
    if ( @client == null || client.isBot() || client.state() < CS_CONNECTED )
        return false;

    int h = client.getUserInfoKey( "handicap" ).toInt();
    return ( h >= 1 && h <= 90 );
}

// Returns false when a player with handicap 1..90 attempts to join a playing team
// so GT_PlayerRespawn aborts item/weapon setup and OnThink moves them safely.
bool WF_Ranked_Handicap_CheckTeamJoin( Entity @ent, int old_team, int new_team )
{
    if ( new_team == TEAM_SPECTATOR || @ent == null || @ent.client == null )
        return true;

    if ( !WF_Handicap_IsDisallowed( @ent.client ) )
        return true;

    int slot = ent.playerNum;
    if ( slot >= 0 && uint( slot ) < g_wfHandicapPendingMove.length() )
        g_wfHandicapPendingMove[uint( slot )] = true;

    return false;
}

void WF_Ranked_Handicap_OnScoreEvent( Client @client, const String &in score_event, const String &in args )
{
    if ( score_event == "disconnect" )
    {
        if ( @client == null )
            return;
        Entity @ent = @client.getEnt();
        if ( @ent == null )
            return;
        int slot = ent.playerNum;
        if ( slot >= 0 && uint( slot ) < g_wfHandicapPendingMove.length() )
        {
            g_wfHandicapPendingMove[uint( slot )] = false;
            g_wfHandicapLastWarnTime[uint( slot )] = -10000;
        }
        return;
    }

    if ( score_event == "userinfochanged" )
    {
        if ( @client == null || client.isBot() || client.state() < CS_CONNECTED )
            return;

        Entity @ent = @client.getEnt();
        if ( @ent == null || ent.team == TEAM_SPECTATOR )
            return;

        if ( WF_Handicap_IsDisallowed( @client ) )
        {
            int slot = ent.playerNum;
            if ( slot >= 0 && uint( slot ) < g_wfHandicapPendingMove.length() )
                g_wfHandicapPendingMove[uint( slot )] = true;
        }
    }
}

void WF_Ranked_Handicap_OnThink()
{
    if ( int( g_wfHandicapPendingMove.length() ) < maxClients )
        WF_Ranked_Handicap_ResetSlots();

    int64 nowMono = WF_Ranked_GetMonoClockMs();

    for ( int i = 0; i < maxClients; i++ )
    {
        if ( !g_wfHandicapPendingMove[uint( i )] )
            continue;

        g_wfHandicapPendingMove[uint( i )] = false;

        Client @c = @G_GetClient( i );
        Entity @ent = ( @c != null ) ? @c.getEnt() : null;
        if ( @c == null || @ent == null || c.state() < CS_CONNECTED || c.isBot() || ent.team == TEAM_SPECTATOR )
            continue;

        if ( !WF_Handicap_IsDisallowed( @c ) )
            continue;

        G_CmdExecute( "putteam " + i + " spec\n" );

        if ( nowMono - g_wfHandicapLastWarnTime[uint( i )] >= WF_RANKED_HANDICAP_WARN_COOLDOWN_MS )
        {
            g_wfHandicapLastWarnTime[uint( i )] = nowMono;
            G_PrintMsg( ent, "^1[Warfork Ranked]^7 Handicap (" + c.getUserInfoKey( "handicap" ) + ") is disabled in ranked duels. Run ^3handicap 0^7 in console to join.\n" );
            G_CenterPrintMsg( ent, "Handicap is disabled!\nSet handicap 0 in console" );
        }
    }
}
