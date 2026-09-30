-- Booking rules, special dates and delivery radius per cafe (TAPeatit A-21,
-- A-20, A-16). Additive and defaulted; the defaults are today's hard-coded
-- behaviour (30-min slots, 90 days ahead, last seating 30 min before close).
--
-- `branches` syncs both ways: the remote needs the identical migration
-- (tap_backend_main, same name) deployed together with this one,
-- or the first branch row carrying these columns jams sync apply (42703).

-- A-21
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "booking_slot_minutes" INTEGER NOT NULL DEFAULT 30;
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "booking_horizon_days" INTEGER NOT NULL DEFAULT 90;
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "table_hold_minutes" INTEGER NOT NULL DEFAULT 15;
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "last_seating_minutes" INTEGER NOT NULL DEFAULT 30;
-- A-20: [{ date: "YYYY-MM-DD", closed: bool, opensAt?: "HH:MM", closesAt?: "HH:MM", note?: text }]
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "special_days" JSONB NOT NULL DEFAULT '[]';
-- A-16: deliver within this many km of the pin; null = no limit.
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "delivery_radius_km" DECIMAL(6,2);

-- Sync writes rows past every DTO, so the sane ranges live in the table too.
ALTER TABLE "branches" DROP CONSTRAINT IF EXISTS "branches_booking_rules_sane";
ALTER TABLE "branches" ADD CONSTRAINT "branches_booking_rules_sane" CHECK (
  "booking_slot_minutes" IN (15, 30, 60)
  AND "booking_horizon_days" BETWEEN 1 AND 365
  AND "table_hold_minutes" BETWEEN 0 AND 120
  AND "last_seating_minutes" BETWEEN 0 AND 240
  AND ("delivery_radius_km" IS NULL OR "delivery_radius_km" > 0)
);
