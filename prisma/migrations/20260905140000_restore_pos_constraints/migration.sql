-- Restore the POS constraints that the unify migration
-- (20260905130000_unify_customer_facing_schema) dropped.
--
-- That migration was generated with `prisma migrate diff` against a database
-- snapshot taken mid-reconciliation, so it dropped a set of indexes and mirror-
-- table foreign keys — and relaxed orders.delivery_fee — that the final schema
-- actually keeps. The live DB was patched by hand at the time; this migration
-- puts the same changes into the chain so a fresh `migrate deploy` reproduces
-- the committed schema.prisma exactly.

-- delivery_fee is never null: an order with no delivery leg simply pays 0.
UPDATE "orders" SET "delivery_fee" = 0 WHERE "delivery_fee" IS NULL;
ALTER TABLE "orders"
  ALTER COLUMN "delivery_fee" SET DEFAULT 0,
  ALTER COLUMN "delivery_fee" SET NOT NULL;

-- Per-shift order numbering. shift_id is nullable now (online/customer orders
-- carry none); Postgres treats those NULLs as distinct, so the uniqueness only
-- binds POS orders taken during a shift, which is the intent.
CREATE UNIQUE INDEX IF NOT EXISTS "orders_shift_order_number" ON "orders"("shift_id", "order_number");

-- Hot-path indexes.
CREATE INDEX IF NOT EXISTS "order_items_order_id_cancelled_at_idx" ON "order_items"("order_id", "cancelled_at");
CREATE INDEX IF NOT EXISTS "promotion_targets_promotion_id_idx" ON "promotion_targets"("promotion_id");
CREATE INDEX IF NOT EXISTS "promotions_branch_id_is_active_idx" ON "promotions"("branch_id", "is_active");

-- Mirror-table foreign keys.
ALTER TABLE "dish_categories" ADD CONSTRAINT "dish_categories_dish_id_fkey" FOREIGN KEY ("dish_id") REFERENCES "dishes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dish_categories" ADD CONSTRAINT "dish_categories_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "combo_categories" ADD CONSTRAINT "combo_categories_combo_id_fkey" FOREIGN KEY ("combo_id") REFERENCES "combos"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "combo_categories" ADD CONSTRAINT "combo_categories_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "order_item_combo_slot_option_extras" ADD CONSTRAINT "order_item_combo_slot_option_extras_order_item_combo_slot__fkey" FOREIGN KEY ("order_item_combo_slot_option_id") REFERENCES "order_item_combo_slot_options"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "order_item_combo_slot_option_extras" ADD CONSTRAINT "order_item_combo_slot_option_extras_extra_id_fkey" FOREIGN KEY ("extra_id") REFERENCES "extras"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "promotion_targets" ADD CONSTRAINT "promotion_targets_dish_id_fkey" FOREIGN KEY ("dish_id") REFERENCES "dishes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "promotion_targets" ADD CONSTRAINT "promotion_targets_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "promotion_targets" ADD CONSTRAINT "promotion_targets_combo_id_fkey" FOREIGN KEY ("combo_id") REFERENCES "combos"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "order_promotions" ADD CONSTRAINT "order_promotions_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "order_promotions" ADD CONSTRAINT "order_promotions_promotion_id_fkey" FOREIGN KEY ("promotion_id") REFERENCES "promotions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
