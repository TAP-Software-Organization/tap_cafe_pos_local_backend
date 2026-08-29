-- Waiter-controlled "served to guest" flag per order line, separate from the
-- kitchen cook status.
ALTER TABLE "order_items" ADD COLUMN "served" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "order_items" ADD COLUMN "served_at" TIMESTAMPTZ(6);
