-- The promotion's name on a bill, in the language the bill is printed in.
--
-- order_promotions already keeps the name a promotion had when it applied, so
-- that renaming it next week does not rewrite a receipt printed this week.
-- But it kept one name of the three a promotion has, and that one was always
-- English: a Russian receipt printed "10% breakfast".
--
-- So the snapshot takes all three, and the language is chosen when printing,
-- where the printer's own language is already known.
--
-- order_promotions syncs both ways, so the remote needs this migration under
-- the SAME NAME deployed with it, or the first row carrying these columns
-- jams sync apply with 42703.
--
-- Both nullable on purpose: a promotion with no Russian name set has nothing
-- to snapshot, and every row written before this migration has nothing
-- either. Both read as "only English is known", which is what the receipt
-- then prints — a line in the wrong language beats a blank one.

ALTER TABLE "order_promotions" ADD COLUMN IF NOT EXISTS "name_ru_snapshot" VARCHAR(50);
ALTER TABLE "order_promotions" ADD COLUMN IF NOT EXISTS "name_tm_snapshot" VARCHAR(50);
