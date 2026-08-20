-- Floor-plan table status: FREE / OCCUPIED / RESERVED / DIRTY.
CREATE TYPE "TableStatus" AS ENUM ('FREE', 'OCCUPIED', 'RESERVED', 'DIRTY');

ALTER TABLE "tables" ADD COLUMN "status" "TableStatus" NOT NULL DEFAULT 'FREE';

-- Tables that already have a live order start as OCCUPIED.
UPDATE "tables" SET "status" = 'OCCUPIED'
WHERE "id" IN (
  SELECT DISTINCT "table_id"
  FROM "orders"
  WHERE "table_id" IS NOT NULL
    AND "order_status" NOT IN ('CLOSED', 'CANCELLED')
);
