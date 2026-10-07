-- What a table booking costs, and the password that guards a menu tablet.
--
-- Both tables sync both ways, so the remote needs this migration under the
-- SAME NAME (tap_backend_main) deployed together with it, or the first branch
-- or order row carrying these columns jams sync apply with 42703.
--
-- Additive and defaulted throughout: a box that has not run this yet keeps
-- working, and a row that arrives without the columns reads as "no fee, no
-- password".

-- A-xx: the price of holding a table. Charged once per booking, on top of the
-- food and never discounted — a promotion takes money off the menu, not off
-- the table.
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "booking_fee" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- One password for every menu tablet in the branch, bcrypt. NULL means none
-- has been set, and the tablets say so rather than letting anyone through.
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "menu_password_hash" VARCHAR(255);

-- Sync writes rows past every DTO, so the sane range lives in the table too.
ALTER TABLE "branches" DROP CONSTRAINT IF EXISTS "branches_booking_fee_sane";
ALTER TABLE "branches" ADD CONSTRAINT "branches_booking_fee_sane"
  CHECK ("booking_fee" >= 0);

-- What this order was charged for its table, snapshotted the way delivery is:
-- the branch's price can change tomorrow and this bill must not.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "booking_fee" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- Which booking it was charged for, so a second trip to the same table during
-- the same booking is not charged again. Deliberately no foreign key: sync
-- applies rows with triggers off and in no guaranteed order, and a booking
-- that has not landed yet must not refuse the order that names it.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "reservation_id" UUID;

ALTER TABLE "orders" DROP CONSTRAINT IF EXISTS "orders_booking_fee_sane";
ALTER TABLE "orders" ADD CONSTRAINT "orders_booking_fee_sane"
  CHECK ("booking_fee" >= 0);

CREATE INDEX IF NOT EXISTS "orders_reservation_id_idx" ON "orders"("reservation_id");
