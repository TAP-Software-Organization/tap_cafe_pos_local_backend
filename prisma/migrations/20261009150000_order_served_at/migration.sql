-- When the food was handed over, beside when it was ready and when it was paid.
--
-- Every other state of an order already has its moment — sent_at, ready_at,
-- bill_requested_at, paid_at, closed_at, cancelled_at — and SERVED (card #72)
-- arrived without one. The gap between ready and handed over is the number a
-- kitchen is judged on; without this column it cannot be asked for afterwards.
--
-- orders syncs both ways, so the remote needs this migration under the SAME
-- NAME deployed with it, or the first order carrying the column jams apply
-- with 42703.
--
-- Nullable and additive: every order written before this reads as "we do not
-- know when", which is the truth.

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "served_at" TIMESTAMPTZ(6);
