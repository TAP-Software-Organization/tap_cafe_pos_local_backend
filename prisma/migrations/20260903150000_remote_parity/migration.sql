-- Schema parity with the remote, so replication can carry whole rows.
--
-- Sync ships each row as jsonb and rebuilds it with jsonb_populate_record, so a
-- column present on one side and absent on the other stops the queue dead. The
-- first real run stalled here: extras.image_id existed only locally.
--
-- Everything below is additive except that one drop, so it is safe to apply
-- while the backend is serving.

-- Enums the delivery and subscription columns depend on.
DO $$ BEGIN
  CREATE TYPE "DiscountType" AS ENUM ('PERCENT', 'FIXED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "SubscriptionType" AS ENUM ('TRIAL', 'BASIC', 'PRO');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "branches"
  ADD COLUMN IF NOT EXISTS "delivery_enabled" BOOLEAN NOT NULL DEFAULT false;

-- category_id is the remote's denormalised primary category. The join table
-- dish_categories remains the source of truth for multi-category membership;
-- this column exists so both sides carry the same shape.
ALTER TABLE "dishes"
  ADD COLUMN IF NOT EXISTS "category_id" UUID,
  ADD COLUMN IF NOT EXISTS "is_stoplisted" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "stoplisted_at" TIMESTAMPTZ;

-- No foreign key: gift_cards is a remote-only table, so the column carries the
-- value for replication without asserting a relationship this database cannot
-- satisfy.
ALTER TABLE "order_payments"
  ADD COLUMN IF NOT EXISTS "gift_card_id" UUID;

-- Delivery orders reach a cafe from the customer apps, so the local backend
-- has to be able to hold one.
ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "delivery_address" VARCHAR(250),
  ADD COLUMN IF NOT EXISTS "delivery_fee" DECIMAL(10,2),
  ADD COLUMN IF NOT EXISTS "delivery_lat" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "delivery_lng" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "delivery_note" VARCHAR(250),
  ADD COLUMN IF NOT EXISTS "discount_type" "DiscountType",
  ADD COLUMN IF NOT EXISTS "discount_value" DECIMAL(10,2),
  ADD COLUMN IF NOT EXISTS "estimated_at" TIMESTAMPTZ;

ALTER TABLE "tenants"
  ADD COLUMN IF NOT EXISTS "owner_user_id" UUID,
  ADD COLUMN IF NOT EXISTS "subscription_type" "SubscriptionType" NOT NULL DEFAULT 'TRIAL',
  ADD COLUMN IF NOT EXISTS "trial_expires_at" TIMESTAMPTZ;

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "is_platform_user" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "phone_verified" BOOLEAN NOT NULL DEFAULT true;

-- Dropped rather than mirrored: extras carry no image in this product.
ALTER TABLE "extras" DROP COLUMN IF EXISTS "image_id";
