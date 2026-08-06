-- CreateTable
CREATE TABLE "dish_categories" (
    "dish_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,

    CONSTRAINT "dish_categories_pkey" PRIMARY KEY ("dish_id","category_id")
);

-- Backfill from the old single category_id column
INSERT INTO "dish_categories" ("dish_id", "category_id")
SELECT "id", "category_id" FROM "dishes" WHERE "category_id" IS NOT NULL;

-- DropForeignKey
ALTER TABLE "dishes" DROP CONSTRAINT "dishes_category_id_fkey";

-- AlterTable
ALTER TABLE "dishes" DROP COLUMN "category_id";

-- AddForeignKey
ALTER TABLE "dish_categories" ADD CONSTRAINT "dish_categories_dish_id_fkey" FOREIGN KEY ("dish_id") REFERENCES "dishes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dish_categories" ADD CONSTRAINT "dish_categories_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
