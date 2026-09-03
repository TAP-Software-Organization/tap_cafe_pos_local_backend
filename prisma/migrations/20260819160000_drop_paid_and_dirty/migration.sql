-- Two states that cost more than they were worth in a cafe this size.
--
-- PAID sat between "money taken" and "order finished". Nothing ever moved an
-- order out of it: the cashier's only button called /close, which refused
-- anything that was not already PAID, and no client ever captured a payment —
-- so the pay button could not work at all. Paying now closes the order.
--
-- DIRTY marked a table as needing a wipe after the bill was settled. Staff had
-- no screen to clear it from, so a table could get stuck dirty forever. A
-- closed order now frees the table outright.
--
-- Postgres cannot drop a value from an enum, so both types are rebuilt.

UPDATE "orders" SET "order_status" = 'CLOSED' WHERE "order_status" = 'PAID';
UPDATE "tables" SET "status" = 'FREE' WHERE "status" = 'DIRTY';

-- The partial unique index that enforces one active order per table carries
-- 'CLOSED'/'CANCELLED' typed as the old enum in its predicate, so the column
-- cannot be retyped while it exists. Dropped here and rebuilt below.
DROP INDEX "orders_one_active_per_table";

ALTER TYPE "OrderStatus" RENAME TO "OrderStatus_old";
CREATE TYPE "OrderStatus" AS ENUM (
  'PENDING', 'OPEN', 'SENT_TO_KITCHEN', 'COOKING', 'READY',
  'OUT_FOR_DELIVERY', 'DELIVERED', 'CLOSED', 'CANCELLED'
);
ALTER TABLE "orders"
  ALTER COLUMN "order_status" DROP DEFAULT,
  ALTER COLUMN "order_status" TYPE "OrderStatus" USING "order_status"::text::"OrderStatus",
  ALTER COLUMN "order_status" SET DEFAULT 'OPEN';
DROP TYPE "OrderStatus_old";

-- PENDING is excluded for the same reason as in the migration that first
-- created this index: a PENDING order is one a customer placed and nobody has
-- accepted, and several guests can scan one table's QR before staff touch any
-- of them. Rebuilding it without that exclusion fails against real data.
CREATE UNIQUE INDEX "orders_one_active_per_table"
  ON "orders" ("table_id")
  WHERE "table_id" IS NOT NULL
    AND "order_status" NOT IN ('CLOSED', 'CANCELLED', 'PENDING');

ALTER TYPE "TableStatus" RENAME TO "TableStatus_old";
CREATE TYPE "TableStatus" AS ENUM ('FREE', 'OCCUPIED', 'RESERVED');
ALTER TABLE "tables"
  ALTER COLUMN "status" DROP DEFAULT,
  ALTER COLUMN "status" TYPE "TableStatus" USING "status"::text::"TableStatus",
  ALTER COLUMN "status" SET DEFAULT 'FREE';
DROP TYPE "TableStatus_old";
