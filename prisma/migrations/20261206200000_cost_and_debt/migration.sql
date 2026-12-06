-- «По закупочной» и «В долг» (Lounge Bar, 6 Dec 2026).
--
-- 1. A service marked `at_cost` prices the order at what it cost the cafe:
--    the tech-card cost of every line at the average purchase price. It is a
--    DISCOUNT line whose total the box works out as (bill − cost), so the guest
--    pays the cost. Only someone with `orders.cost_price` may put it on or take
--    it off. A box that does not know the column sees an ordinary FIXED 0
--    discount and charges full price — never less than it should.
--
-- 2. A bill can be closed as a debt: the order closes with nothing paid and a
--    `debts` row names who owes it — a customer or one of the staff. The money
--    comes in later as `debt_payments`, cash or card, in the shift that is open
--    then. Both tables are written by the box only (R9: the box is where money
--    is recorded) and carry branch_id, so sync_row_branch resolves them by its
--    first rule.
--
-- No foreign keys between synced tables (R4): order_id, debtor_id and debt_id
-- are plain ids. Kinds are checked varchars, not enums, so a later kind is a
-- CHECK change, not an enum value an old box would fail on.

ALTER TABLE "service_charges" ADD COLUMN IF NOT EXISTS "at_cost" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "order_service_charges" ADD COLUMN IF NOT EXISTS "at_cost" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "debts" (
  "id"            UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"     UUID NOT NULL,
  "order_id"      UUID NOT NULL,
  "order_number"  INTEGER,
  "debtor_kind"   VARCHAR(16) NOT NULL,
  "debtor_id"     UUID,
  "debtor_name"   VARCHAR(120) NOT NULL,
  "debtor_phone"  VARCHAR(20),
  "amount"        DECIMAL(10,2) NOT NULL,
  "repaid_amount" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "note"          VARCHAR(250),
  "created_by"    UUID,
  "closed_at"     TIMESTAMPTZ(6),
  "created_at"    TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"    TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "debts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "debts_debtor_kind_check" CHECK ("debtor_kind" IN ('CUSTOMER', 'STAFF')),
  CONSTRAINT "debts_amount_check" CHECK ("amount" > 0 AND "repaid_amount" >= 0 AND "repaid_amount" <= "amount")
);

ALTER TABLE "debts" DROP CONSTRAINT IF EXISTS "debts_branch_id_fkey";
ALTER TABLE "debts" ADD CONSTRAINT "debts_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One debt per order.
CREATE UNIQUE INDEX IF NOT EXISTS "debts_order_id_key" ON "debts"("order_id");
CREATE INDEX IF NOT EXISTS "debts_branch_created_idx" ON "debts"("branch_id", "created_at");
CREATE INDEX IF NOT EXISTS "debts_debtor_idx" ON "debts"("debtor_id");

CREATE TABLE IF NOT EXISTS "debt_payments" (
  "id"         UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"  UUID NOT NULL,
  "debt_id"    UUID NOT NULL,
  "shift_id"   UUID,
  "type"       VARCHAR(16) NOT NULL,
  "amount"     DECIMAL(10,2) NOT NULL,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "debt_payments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "debt_payments_type_check" CHECK ("type" IN ('CASH', 'CARD')),
  CONSTRAINT "debt_payments_amount_check" CHECK ("amount" > 0)
);

ALTER TABLE "debt_payments" DROP CONSTRAINT IF EXISTS "debt_payments_branch_id_fkey";
ALTER TABLE "debt_payments" ADD CONSTRAINT "debt_payments_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX IF NOT EXISTS "debt_payments_debt_idx" ON "debt_payments"("debt_id");
CREATE INDEX IF NOT EXISTS "debt_payments_shift_idx" ON "debt_payments"("shift_id");

SELECT sync_attach('debts');
SELECT sync_attach('debt_payments');
