-- Платные услуги филиала (1 Dec 2026).
--
-- A branch's own list of things it charges for besides the food: a VIP room,
-- a corkage, a table setting. Until now a bill could carry exactly two such
-- figures, both single columns on `branches` — the service percent and the
-- booking fee — so a cafe that wanted a third had nowhere to put it.
--
-- One row is one thing the cafe sells that is not a dish. `charge_type` says
-- how its price is read: FIXED is `amount` in manat, PERCENT is `amount` per
-- cent of the food on the bill. The branch's own service percent stays where
-- it is; this list is beside it, not instead of it.
--
-- `hall_id` is how a charge becomes automatic: a charge naming a hall is put
-- on every order at a table in that hall, and one naming no hall is only ever
-- added by hand. It is a plain id and not a foreign key on purpose — `halls`
-- is synced, and a key would park a charge that arrived before its hall (R4
-- of the sync contract). A charge whose hall is gone falls back to being a
-- manual one, which is the safe direction: nothing is charged by accident.
--
-- `charge_type` is a checked varchar rather than an enum, for the reason
-- `staff_presence.source` is: a later kind of price is then a CHECK change
-- instead of an enum value an older box fails on with 22P02.
--
-- Soft-deleted. A charge already written onto an order keeps its own snapshot
-- of the name and the price, so dropping it from the list never rewrites an
-- old bill; `deleted_at` is what keeps it out of the pickers while the rows
-- that point at it stay readable.
CREATE TABLE IF NOT EXISTS "service_charges" (
  "id"          UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"   UUID NOT NULL,
  "name"        VARCHAR(120) NOT NULL,
  "name_ru"     VARCHAR(120),
  "name_tm"     VARCHAR(120),
  "name_tr"     VARCHAR(120),
  "charge_type" VARCHAR(16) NOT NULL DEFAULT 'FIXED',
  "amount"      DECIMAL(10, 2) NOT NULL DEFAULT 0,
  "hall_id"     UUID,
  "is_active"   BOOLEAN NOT NULL DEFAULT true,
  "sort_order"  INTEGER NOT NULL DEFAULT 0,
  "deleted_at"  TIMESTAMPTZ(6),
  "created_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "service_charges_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "service_charges_type_check"
    CHECK ("charge_type" IN ('FIXED', 'PERCENT')),
  -- A negative charge would be a discount wearing the wrong name, and a
  -- percentage over a hundred takes more than the food cost.
  CONSTRAINT "service_charges_amount_check" CHECK ("amount" >= 0),
  CONSTRAINT "service_charges_percent_check"
    CHECK ("charge_type" <> 'PERCENT' OR "amount" <= 100)
);

ALTER TABLE "service_charges" DROP CONSTRAINT IF EXISTS "service_charges_branch_id_fkey";
ALTER TABLE "service_charges" ADD CONSTRAINT "service_charges_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The settings screen reads a branch's list in its own order; the order
-- pricing asks which charges a hall carries.
CREATE INDEX IF NOT EXISTS "service_charges_branch_sort_idx"
  ON "service_charges"("branch_id", "sort_order");
CREATE INDEX IF NOT EXISTS "service_charges_hall_idx"
  ON "service_charges"("hall_id");

-- Capture. The table carries branch_id, so sync_row_branch resolves it by its
-- first rule, and push-scope needs no rule of its own.
SELECT sync_attach('service_charges');
