-- CreateTable
CREATE TABLE "combo_categories" (
    "combo_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,

    CONSTRAINT "combo_categories_pkey" PRIMARY KEY ("combo_id","category_id")
);

-- AddForeignKey
ALTER TABLE "combo_categories" ADD CONSTRAINT "combo_categories_combo_id_fkey" FOREIGN KEY ("combo_id") REFERENCES "combos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "combo_categories" ADD CONSTRAINT "combo_categories_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
