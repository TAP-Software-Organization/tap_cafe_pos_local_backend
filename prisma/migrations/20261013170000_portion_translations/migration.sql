-- A portion in all three languages.
--
-- A size went in as one string, which is fine for "S" and "30 cm" and wrong
-- for "Большая порция": the guest tablet, the kitchen screen and the receipt
-- each print in their own language, and a single name forced one of them to
-- read in somebody else's.
--
-- So a portion is named the way a dish is: name_en is the base every client
-- falls back to, name_ru and name_tm are filled in when the cafe has them.
-- The existing column is renamed rather than left beside the new ones — a
-- `name` next to a `name_en` is two places to look for the same thing, and
-- the rows already in the table are the English they were imported as.
ALTER TABLE "dish_variants" RENAME COLUMN "name" TO "name_en";
ALTER TABLE "dish_variants" ADD COLUMN IF NOT EXISTS "name_ru" VARCHAR(120);
ALTER TABLE "dish_variants" ADD COLUMN IF NOT EXISTS "name_tm" VARCHAR(120);

-- And the snapshot on the line, the same way the dish's own name is kept in
-- three: a ticket prints in its printer's language, and by then the portion
-- may have been renamed. variant_name stays the base, matching name_snapshot
-- beside it.
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "variant_name_ru" VARCHAR(120);
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "variant_name_tm" VARCHAR(120);
