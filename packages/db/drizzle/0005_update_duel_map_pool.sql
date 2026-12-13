INSERT INTO "maps" ("slug", "display_name", "is_stock", "gametypes") VALUES
  ('wfdm1', 'flew over', true, ARRAY['duel']::text[]),
  ('wfdm2', 'dream on', true, ARRAY['duel']::text[]),
  ('wfdm3', 'deeper underground', true, ARRAY['duel']::text[]),
  ('wfdm5', 'viciious'' lair', true, ARRAY['duel']::text[]),
  ('wfdm6', 'deeemsix', true, ARRAY['duel']::text[]),
  ('wfdm10', 'deflected', true, ARRAY['duel']::text[]),
  ('wfdm12', 'courtyard', true, ARRAY['duel']::text[]),
  ('36dm22', '36dm22', false, ARRAY['duel']::text[]),
  ('36dm23', '36dm23', false, ARRAY['duel']::text[]),
  ('acidwdm2', 'unbalanced', false, ARRAY['duel']::text[])
ON CONFLICT ("slug") DO UPDATE SET
  "display_name" = EXCLUDED."display_name",
  "is_stock" = EXCLUDED."is_stock",
  "gametypes" = EXCLUDED."gametypes";--> statement-breakpoint
DELETE FROM "maps" WHERE "slug" = 'wfdm11';
