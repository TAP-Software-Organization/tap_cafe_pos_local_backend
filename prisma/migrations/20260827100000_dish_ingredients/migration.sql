-- Free-text ingredient list per dish, one column per language like the name
-- and the description already are.
ALTER TABLE "dishes"
  ADD COLUMN "ingredients_en" VARCHAR(500),
  ADD COLUMN "ingredients_ru" VARCHAR(500),
  ADD COLUMN "ingredients_tm" VARCHAR(500);
