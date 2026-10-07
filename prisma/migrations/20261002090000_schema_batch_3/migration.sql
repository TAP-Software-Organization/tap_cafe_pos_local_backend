-- Schema batch 3 (TAPeatit) — the PARITY half of tap_cafe_pos_backend's
-- migration of the same name: public order numbers (W-011), courier v2 C2
-- (C-10 fee, C-11 address parts, C-31 cash hand-over, A-84 last seen),
-- reservation cancel reason (A-37), promotion limits and guest content
-- (A-56, A-57).
--
-- Additive and nullable/defaulted. These tables sync both ways, so deploy
-- this together with the remote one, or the first row carrying the new
-- columns jams sync apply (42703). The remote's server-only part (split
-- opening hours, Web Push subscriptions) has no twin here.

-- W-011: the guest-facing number, allocated by the box only as MAX+1 under a
-- per-branch lock (no counter column: branch rows sync both ways, and a stale
-- counter coming back from the other node would hand out a used number).
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "public_number" INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS "orders_branch_id_public_number_key" ON "orders"("branch_id", "public_number");

-- C-10: courier fee per delivery, snapshotted from the branch.
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "courier_fee" DECIMAL(10,2);
ALTER TABLE "deliveries" ADD COLUMN IF NOT EXISTS "courier_fee" DECIMAL(10,2);

-- C-11: the rest of the address in parts.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "delivery_entrance" VARCHAR(20);
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "delivery_floor" VARCHAR(20);
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "delivery_flat" VARCHAR(20);

-- C-31: cash a courier holds, and its hand-over (no FK: staff may not exist on every node).
ALTER TABLE "deliveries" ADD COLUMN IF NOT EXISTS "cash_collected" DECIMAL(10,2);
ALTER TABLE "deliveries" ADD COLUMN IF NOT EXISTS "cash_handed_over_at" TIMESTAMPTZ(6);
ALTER TABLE "deliveries" ADD COLUMN IF NOT EXISTS "handed_over_by" UUID;

-- A-84
ALTER TABLE "couriers" ADD COLUMN IF NOT EXISTS "last_seen_at" TIMESTAMPTZ(6);

-- A-37
ALTER TABLE "reservations" ADD COLUMN IF NOT EXISTS "cancel_reason" VARCHAR(250);

-- A-56 / A-57
ALTER TABLE "promotions" ADD COLUMN IF NOT EXISTS "max_uses_per_guest" INTEGER;
ALTER TABLE "promotions" ADD COLUMN IF NOT EXISTS "badge_en" VARCHAR(30);
ALTER TABLE "promotions" ADD COLUMN IF NOT EXISTS "badge_ru" VARCHAR(30);
ALTER TABLE "promotions" ADD COLUMN IF NOT EXISTS "badge_tm" VARCHAR(30);
ALTER TABLE "promotions" ADD COLUMN IF NOT EXISTS "banner_url" VARCHAR(500);
ALTER TABLE "promotions" ADD COLUMN IF NOT EXISTS "show_on_home" BOOLEAN NOT NULL DEFAULT false;
