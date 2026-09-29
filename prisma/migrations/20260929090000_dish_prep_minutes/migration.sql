-- How long the kitchen needs for a dish, in whole minutes.
--
-- Nullable on purpose: null means nobody has timed this dish, which is a
-- different thing from "it is ready instantly". Every surface that shows the
-- number has to tell those two apart.
--
-- IF NOT EXISTS because a deployed box may already have been patched by hand;
-- the same migration then records it rather than failing.
ALTER TABLE "dishes" ADD COLUMN IF NOT EXISTS "prep_minutes" INTEGER;

-- A dish nobody can cook in under four hours is a typo, and 0 is the value a
-- careless client sends when it means "unset". Both are refused here as well
-- as in the DTO, because sync writes rows straight past the API.
ALTER TABLE "dishes" DROP CONSTRAINT IF EXISTS "dishes_prep_minutes_sane";
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_prep_minutes_sane"
  CHECK ("prep_minutes" IS NULL OR ("prep_minutes" > 0 AND "prep_minutes" <= 240));
