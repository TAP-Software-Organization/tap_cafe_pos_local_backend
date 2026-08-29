-- How much of each line has already been printed on a bill.
ALTER TABLE "order_items"
  ADD COLUMN "billed_quantity" INTEGER NOT NULL DEFAULT 0;

-- Orders whose bill has already been out were billed whole: that is all the
-- old flow could do.
UPDATE "order_items" i
SET "billed_quantity" = i."quantity"
FROM "orders" o
WHERE o."id" = i."order_id" AND o."bill_requested_at" IS NOT NULL;
