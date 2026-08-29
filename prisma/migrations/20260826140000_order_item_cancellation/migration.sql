-- Refusing a dish used to mean deleting the row, which lost the fact that a
-- guest had refused anything, why, and whether the kitchen had already made
-- it. These columns record the refusal instead.
CREATE TYPE "OrderItemCancelReason" AS ENUM (
  'GUEST_CHANGED_MIND', 'TOO_SLOW', 'WRONG_ITEM', 'QUALITY', 'OUT_OF_STOCK', 'OTHER'
);

ALTER TABLE "order_items"
  ADD COLUMN "cancel_requested_at" TIMESTAMPTZ(6),
  ADD COLUMN "cancel_requested_by" UUID,
  ADD COLUMN "cancelled_at" TIMESTAMPTZ(6),
  ADD COLUMN "cancelled_by" UUID,
  ADD COLUMN "cancel_reason" "OrderItemCancelReason",
  ADD COLUMN "cancel_note" VARCHAR(250),
  ADD COLUMN "charge_guest" BOOLEAN NOT NULL DEFAULT false;

-- Finding what is still live on an order is the hot path for totals.
CREATE INDEX "order_items_order_id_cancelled_at_idx"
  ON "order_items" ("order_id", "cancelled_at");
