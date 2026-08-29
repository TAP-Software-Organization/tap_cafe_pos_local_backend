-- Delivery orders were accepted by the enum but had nowhere to record where
-- the food was going or what the delivery cost.
ALTER TABLE "orders"
  ADD COLUMN "delivery_address" VARCHAR(255),
  ADD COLUMN "delivery_fee" DECIMAL(10,2) NOT NULL DEFAULT 0;
