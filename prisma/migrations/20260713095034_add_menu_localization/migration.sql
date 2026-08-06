/*
  Menu localization: rename single-locale name/description columns into
  en/ru/tm overlays. Existing rows are backfilled from the old columns so
  this is safe against a non-empty demo DB (seeded categories/dishes/…).
*/

-- categories
ALTER TABLE "categories"
  ADD COLUMN "name_en" VARCHAR(50),
  ADD COLUMN "name_ru" VARCHAR(50),
  ADD COLUMN "name_tm" VARCHAR(50);

UPDATE "categories" SET "name_en" = "name", "name_ru" = "name";
ALTER TABLE "categories" ALTER COLUMN "name_en" SET NOT NULL;
ALTER TABLE "categories" DROP COLUMN "name";

-- combo_slots
ALTER TABLE "combo_slots"
  ADD COLUMN "name_en" VARCHAR(50),
  ADD COLUMN "name_ru" VARCHAR(50),
  ADD COLUMN "name_tm" VARCHAR(50);

UPDATE "combo_slots" SET "name_en" = "name", "name_ru" = "name";
ALTER TABLE "combo_slots" ALTER COLUMN "name_en" SET NOT NULL;
ALTER TABLE "combo_slots" DROP COLUMN "name";

-- combos
ALTER TABLE "combos"
  ADD COLUMN "name_en" VARCHAR(50),
  ADD COLUMN "name_ru" VARCHAR(50),
  ADD COLUMN "name_tm" VARCHAR(50),
  ADD COLUMN "description_en" VARCHAR(250),
  ADD COLUMN "description_ru" VARCHAR(250),
  ADD COLUMN "description_tm" VARCHAR(250);

UPDATE "combos"
SET
  "name_en" = "name",
  "name_ru" = "name",
  "description_en" = "description",
  "description_ru" = "description";
ALTER TABLE "combos" ALTER COLUMN "name_en" SET NOT NULL;
ALTER TABLE "combos" DROP COLUMN "name", DROP COLUMN "description";

-- dishes
ALTER TABLE "dishes"
  ADD COLUMN "name_en" VARCHAR(250),
  ADD COLUMN "name_ru" VARCHAR(250),
  ADD COLUMN "name_tm" VARCHAR(250),
  ADD COLUMN "description_en" VARCHAR(250),
  ADD COLUMN "description_ru" VARCHAR(250),
  ADD COLUMN "description_tm" VARCHAR(250);

UPDATE "dishes"
SET
  "name_en" = "name",
  "name_ru" = "name",
  "description_en" = "description",
  "description_ru" = "description";
ALTER TABLE "dishes" ALTER COLUMN "name_en" SET NOT NULL;
ALTER TABLE "dishes" DROP COLUMN "name", DROP COLUMN "description";

-- extras
ALTER TABLE "extras"
  ADD COLUMN "name_en" VARCHAR(50),
  ADD COLUMN "name_ru" VARCHAR(50),
  ADD COLUMN "name_tm" VARCHAR(50);

UPDATE "extras" SET "name_en" = "name", "name_ru" = "name";
ALTER TABLE "extras" ALTER COLUMN "name_en" SET NOT NULL;
ALTER TABLE "extras" DROP COLUMN "name";
