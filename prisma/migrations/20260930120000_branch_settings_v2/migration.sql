-- Cafe settings the guest site acts on (TAPeatit A-04, A-08, A-12, A-13, A-14).
-- All additive and defaulted, so older code on either side ignores them.
--
-- `branches` syncs both ways: the remote needs the identical migration
-- (tap_backend_main, same name) deployed together with this one,
-- or the first branch row carrying these columns jams sync apply (42703).

-- A-04: several phones, each { label, number, primary }. `phone` stays the
-- primary's mirror for every client that reads one number.
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "phones" JSONB NOT NULL DEFAULT '[]';
-- A-08: cuisine codes ("turkmen", "pizza", …) for guest filters and cards.
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "cuisines" TEXT[] NOT NULL DEFAULT '{}';
-- A-12: table booking and pre-order on the guest site.
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "accepts_reservations" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "allows_preorder" BOOLEAN NOT NULL DEFAULT true;
-- A-13: online orders paused until this moment (busy kitchen).
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "orders_paused_until" TIMESTAMPTZ(6);
-- A-14: free delivery from this food subtotal, and the delivery time range.
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "free_delivery_from" DECIMAL(10,2);
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "delivery_eta_min" INTEGER;
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "delivery_eta_max" INTEGER;
