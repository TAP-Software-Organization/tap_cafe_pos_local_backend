-- What each line of an order actually came down to after the offers on it.
--
-- order_promotions holds one row per promotion with one sum for the whole
-- order, and the engine's per-line attribution (AppliedPromotion.byLine) was
-- thrown away the moment the evaluation ended. So the card and the receipt
-- could only print the gross price of a dish: a guest reading either saw
-- 10.00 for something the offer had made 8.00, and the discount appeared as a
-- lump at the bottom with nothing to tie it to.
--
-- Only item-scope offers land here. An order-scope one is taken off the order
-- as a whole and belongs to no dish, so it stays where it was, in the order's
-- own discount_total — a line it was never charged against must not be struck
-- through.
--
-- order_items syncs both ways, so the remote needs this migration under the
-- SAME NAME deployed with it, or the first order carrying the column jams
-- apply with 42703.
--
-- Additive with a default: every line written before this reads as "nothing
-- came off", which is what those lines said anyway.

ALTER TABLE "order_items"
  ADD COLUMN IF NOT EXISTS "discount_amount" NUMERIC(10, 2) NOT NULL DEFAULT 0;
