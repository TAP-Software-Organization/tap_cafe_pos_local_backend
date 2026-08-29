-- Drop the transient DRAFT order status: staff-made orders are now real
-- (OPEN) from creation, matching tablet orders that land PENDING then OPEN.
-- No rows currently hold DRAFT, but coerce any leftovers to OPEN first so the
-- enum swap can't fail.
UPDATE "orders" SET "order_status" = 'OPEN' WHERE "order_status" = 'DRAFT';

ALTER TABLE "orders" ALTER COLUMN "order_status" DROP DEFAULT;

CREATE TYPE "OrderStatus_new" AS ENUM (
  'PENDING',
  'OPEN',
  'SENT_TO_KITCHEN',
  'COOKING',
  'READY',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'PAID',
  'CLOSED',
  'CANCELLED'
);

ALTER TABLE "orders"
  ALTER COLUMN "order_status" TYPE "OrderStatus_new"
  USING ("order_status"::text::"OrderStatus_new");

ALTER TYPE "OrderStatus" RENAME TO "OrderStatus_old";
ALTER TYPE "OrderStatus_new" RENAME TO "OrderStatus";
DROP TYPE "OrderStatus_old";

ALTER TABLE "orders" ALTER COLUMN "order_status" SET DEFAULT 'OPEN';
