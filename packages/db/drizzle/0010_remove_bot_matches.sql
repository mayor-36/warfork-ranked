DELETE FROM "matches"
WHERE "unranked_reason" = 'bot_present'
   OR EXISTS (
     SELECT 1
     FROM "match_participants" mp
     WHERE mp."match_id" = "matches"."id"
       AND mp."is_bot" = true
   );--> statement-breakpoint
DELETE FROM "player_aliases" pa
WHERE NOT EXISTS (
  SELECT 1 FROM "match_participants" mp WHERE mp."steam_id" = pa."steam_id"
)
AND NOT EXISTS (
  SELECT 1 FROM "player_ratings" pr WHERE pr."steam_id" = pa."steam_id"
)
AND NOT EXISTS (
  SELECT 1 FROM "rating_history" rh WHERE rh."steam_id" = pa."steam_id"
)
AND NOT EXISTS (
  SELECT 1 FROM "player_achievements" ach WHERE ach."steam_id" = pa."steam_id"
);--> statement-breakpoint
DELETE FROM "players" p
WHERE NOT EXISTS (
  SELECT 1 FROM "match_participants" mp WHERE mp."steam_id" = p."steam_id"
)
AND NOT EXISTS (
  SELECT 1 FROM "player_ratings" pr WHERE pr."steam_id" = p."steam_id"
)
AND NOT EXISTS (
  SELECT 1 FROM "rating_history" rh WHERE rh."steam_id" = p."steam_id"
)
AND NOT EXISTS (
  SELECT 1 FROM "player_achievements" ach WHERE ach."steam_id" = p."steam_id"
);
