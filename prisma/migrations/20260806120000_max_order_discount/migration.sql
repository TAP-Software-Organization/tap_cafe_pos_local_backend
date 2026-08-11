-- Per-branch upper bound on total promotion discount per order (percent of
-- subtotal). 100 = no extra cap.
ALTER TABLE "branches" ADD COLUMN "max_order_discount_percent" INTEGER NOT NULL DEFAULT 100;
