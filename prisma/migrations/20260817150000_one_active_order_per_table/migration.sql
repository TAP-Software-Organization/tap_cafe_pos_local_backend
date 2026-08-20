-- Enforce "one active order per table" at the DB level. Active = any status
-- except CLOSED / CANCELLED (those free the table). Takeaway orders have a
-- NULL table_id and are excluded. Partial unique indexes can't be expressed
-- in schema.prisma, so this is hand-written and stays out-of-band.
CREATE UNIQUE INDEX "orders_one_active_per_table"
  ON "orders" ("table_id")
  WHERE "table_id" IS NOT NULL
    AND "order_status" NOT IN ('CLOSED', 'CANCELLED');
