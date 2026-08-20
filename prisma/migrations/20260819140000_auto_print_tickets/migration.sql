-- Kitchen tickets now go out on their own, a short pause after the waiter
-- stops adding dishes — nobody presses "send to kitchen". A follow-up order at
-- the same table must print only the new dishes, so each item records whether
-- it has already been on a ticket.
ALTER TABLE "order_items"
  ADD COLUMN "printed_at" TIMESTAMPTZ(6);

-- Anything on an order that already reached the kitchen has been printed by
-- the old manual flow; without this they would all reprint once.
UPDATE "order_items" i
   SET "printed_at" = COALESCE(o."sent_at", o."updated_at")
  FROM "orders" o
 WHERE o."id" = i."order_id"
   AND o."order_status" IN ('SENT_TO_KITCHEN', 'COOKING', 'READY', 'PAID', 'CLOSED');

-- Lets the sweeper find orders with unprinted items without scanning the table.
CREATE INDEX "order_items_unprinted"
  ON "order_items" ("order_id")
  WHERE "printed_at" IS NULL;
