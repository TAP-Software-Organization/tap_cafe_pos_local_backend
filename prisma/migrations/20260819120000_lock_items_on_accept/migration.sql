-- A guest submits an order from the table tablet; the waiter accepts it. What
-- the guest actually ordered must survive that hand-off — a waiter should not
-- be able to quietly drop a dish or change its quantity afterwards.
--
-- Every item present when the order is accepted gets stamped here. NULL means
-- the item was added after acceptance (or the order was opened by staff and
-- never went through acceptance at all), and stays freely editable until the
-- order goes to the kitchen.
ALTER TABLE "order_items"
  ADD COLUMN "locked_at" TIMESTAMPTZ(6);

-- Backfill: orders already past PENDING were accepted before this existed, so
-- treat what they carry as locked. Anything still PENDING has not been handed
-- over yet and stays open.
UPDATE "order_items" i
   SET "locked_at" = o."updated_at"
  FROM "orders" o
 WHERE o."id" = i."order_id"
   AND o."order_status" NOT IN ('PENDING', 'CANCELLED');
