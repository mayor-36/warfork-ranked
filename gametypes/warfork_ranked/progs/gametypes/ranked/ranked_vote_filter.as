/*
Warfork Ranked — Spectator Callvote Filtering (AngelScript)
License: MIT

Prevents non-voting spectators from inflating `callvote` quorum when
`g_inactivity_maxtime > 0` by keeping `client.lastActivity = 1` for spectators
(guarded by `if ( client.lastActivity != 1 )` to minimize work), immediately
restoring `client.lastActivity = levelTime` upon joining a playing team in
`GT_PlayerRespawn`, and protecting active duelists from erroneous inactivity
specs during in-game veto and countdown.
*/

bool[] g_wfVoteFilterIsSpec;

void WF_Ranked_VoteFilter_ResetSlots()
{
    g_wfVoteFilterIsSpec.resize( maxClients );
    for ( int i = 0; i < maxClients; i++ )
        g_wfVoteFilterIsSpec[uint( i )] = false;
}

void WF_Ranked_VoteFilter_Init()
{
    WF_Ranked_VoteFilter_ResetSlots();
}

void WF_Ranked_VoteFilter_OnSpawnGametype()
{
    WF_Ranked_VoteFilter_ResetSlots();
}

void WF_Ranked_VoteFilter_OnScoreEvent( Client @client, const String &in score_event )
{
    if ( score_event != "disconnect" || @client == null )
        return;

    Entity @ent = @client.getEnt();
    if ( @ent == null )
        return;

    int slot = ent.playerNum;
    if ( slot >= 0 && uint( slot ) < g_wfVoteFilterIsSpec.length() )
        g_wfVoteFilterIsSpec[uint( slot )] = false;
}

void WF_Ranked_VoteFilter_OnPlayerRespawn( Entity @ent, int old_team, int new_team )
{
    if ( @ent == null || @ent.client == null || ent.client.isBot() )
        return;

    if ( new_team != TEAM_SPECTATOR )
    {
        ent.client.lastActivity = levelTime;
        int slot = ent.playerNum;
        if ( slot >= 0 && uint( slot ) < g_wfVoteFilterIsSpec.length() )
            g_wfVoteFilterIsSpec[uint( slot )] = false;
    }
}

void WF_Ranked_VoteFilter_OnThink()
{
    Cvar inactCvar( "g_inactivity_maxtime", "0", 0 );
    if ( inactCvar.integer <= 0 )
        return;

    if ( int( g_wfVoteFilterIsSpec.length() ) < maxClients )
        WF_Ranked_VoteFilter_ResetSlots();

    bool protectDuelists = ( WF_Ranked_Veto_IsMatchStartBlocked() || match.getState() == MATCH_STATE_COUNTDOWN );

    for ( int i = 0; i < maxClients; i++ )
    {
        Client @c = @G_GetClient( i );
        if ( @c == null || c.state() < CS_SPAWNED || c.isBot() )
        {
            g_wfVoteFilterIsSpec[uint( i )] = false;
            continue;
        }

        Entity @ent = @c.getEnt();
        if ( @ent == null )
            continue;

        if ( ent.team == TEAM_SPECTATOR )
        {
            g_wfVoteFilterIsSpec[uint( i )] = true;
            if ( c.lastActivity != 1 )
                c.lastActivity = 1;
        }
        else
        {
            if ( g_wfVoteFilterIsSpec[uint( i )] )
            {
                g_wfVoteFilterIsSpec[uint( i )] = false;
                c.lastActivity = levelTime;
            }
            if ( protectDuelists && c.lastActivity != levelTime )
                c.lastActivity = levelTime;
        }
    }
}
