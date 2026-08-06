-- Remove the old free-form order discount — replaced by the promotions
-- engine. discount_total stays (now fed from the order_promotions ledger).
ALTER TABLE "orders" DROP COLUMN "discount_type";
ALTER TABLE "orders" DROP COLUMN "discount_value";
DROP TYPE "DiscountType";

-- CreateEnum
CREATE TYPE "PromotionType" AS ENUM ('PERCENT_OFF', 'FIXED_OFF', 'FIXED_PRICE', 'BUY_X_GET_Y');
CREATE TYPE "PromotionScope" AS ENUM ('ORDER', 'ITEMS');
CREATE TYPE "PromotionTargetRole" AS ENUM ('APPLIES', 'BUY', 'GET');

-- CreateTable
CREATE TABLE "promotions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "branch_id" UUID NOT NULL,
    "name_en" VARCHAR(50) NOT NULL,
    "name_ru" VARCHAR(50),
    "name_tm" VARCHAR(50),
    "type" "PromotionType" NOT NULL,
    "scope" "PromotionScope" NOT NULL DEFAULT 'ITEMS',
    "percent" DECIMAL(5,2),
    "amount" DECIMAL(10,2),
    "max_discount_amount" DECIMAL(10,2),
    "max_reward_sets" INTEGER,
    "starts_at" TIMESTAMPTZ(6),
    "ends_at" TIMESTAMPTZ(6),
    "days_of_week" INTEGER[],
    "time_from_minutes" INTEGER,
    "time_to_minutes" INTEGER,
    "min_order_amount" DECIMAL(10,2),
    "max_uses" INTEGER,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "is_exclusive" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "promotions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "promotion_targets" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "promotion_id" UUID NOT NULL,
    "role" "PromotionTargetRole" NOT NULL DEFAULT 'APPLIES',
    "dish_id" UUID,
    "category_id" UUID,
    "combo_id" UUID,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "discount_percent" DECIMAL(5,2),

    CONSTRAINT "promotion_targets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_promotions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "promotion_id" UUID,
    "name_snapshot" VARCHAR(50) NOT NULL,
    "type_snapshot" "PromotionType" NOT NULL,
    "discount_amount" DECIMAL(10,2) NOT NULL,
    "applied_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_promotions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "promotions_branch_id_is_active_idx" ON "promotions"("branch_id", "is_active");
CREATE INDEX "promotion_targets_promotion_id_idx" ON "promotion_targets"("promotion_id");
CREATE INDEX "order_promotions_order_id_idx" ON "order_promotions"("order_id");
CREATE INDEX "order_promotions_promotion_id_idx" ON "order_promotions"("promotion_id");

-- Exactly one of dish/category/combo must be set on a target (the polymorphic
-- guard that a real FK per column can't express on its own).
ALTER TABLE "promotion_targets" ADD CONSTRAINT "promotion_targets_one_target"
    CHECK (num_nonnulls("dish_id", "category_id", "combo_id") = 1);

-- AddForeignKey
ALTER TABLE "promotions" ADD CONSTRAINT "promotions_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "promotion_targets" ADD CONSTRAINT "promotion_targets_promotion_id_fkey" FOREIGN KEY ("promotion_id") REFERENCES "promotions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "promotion_targets" ADD CONSTRAINT "promotion_targets_dish_id_fkey" FOREIGN KEY ("dish_id") REFERENCES "dishes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "promotion_targets" ADD CONSTRAINT "promotion_targets_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "promotion_targets" ADD CONSTRAINT "promotion_targets_combo_id_fkey" FOREIGN KEY ("combo_id") REFERENCES "combos"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "order_promotions" ADD CONSTRAINT "order_promotions_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "order_promotions" ADD CONSTRAINT "order_promotions_promotion_id_fkey" FOREIGN KEY ("promotion_id") REFERENCES "promotions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
