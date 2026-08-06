-- Preserve temporary "stoplist" hides as inactive before dropping the columns
UPDATE "dishes" SET "is_active" = false WHERE "is_stoplisted" = true;
UPDATE "combos" SET "is_active" = false WHERE "is_stoplisted" = true;

ALTER TABLE "dishes" DROP COLUMN "is_stoplisted";
ALTER TABLE "dishes" DROP COLUMN "stoplisted_at";

ALTER TABLE "combos" DROP COLUMN "is_stoplisted";
ALTER TABLE "combos" DROP COLUMN "stoplisted_at";
