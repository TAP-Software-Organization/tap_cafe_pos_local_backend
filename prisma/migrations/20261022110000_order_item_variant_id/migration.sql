-- Which size was sold, as an id (card #131).
--
-- The line already snapshots the portion's name in three languages, and that
-- stays: a receipt printed next year must say what was sold, not what the
-- size is called now. But a name cannot be looked up — rename "Большая" and a
-- deduction matching by name silently switches recipes. So the id rides
-- alongside, for the one thing an id is for.
--
-- Nullable and unfilled on every existing row: a dish sold in one size has no
-- variant, and an order written by a till on the previous version simply has
-- nothing here (C3).
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "variant_id" UUID;

-- No foreign key to dish_variants on purpose. The line is a snapshot: a cafe
-- that deletes a size must not take its past orders with it, and on the box
-- the order may arrive before the menu row it points at (SYNC-CONTRACT R3/R4).
