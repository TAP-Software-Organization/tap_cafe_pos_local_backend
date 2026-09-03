-- Enforce "one active order per table" at the DB level. Active = any status
-- except CLOSED / CANCELLED (those free the table) and PENDING. Takeaway orders
-- have a NULL table_id and are excluded. Partial unique indexes can't be
-- expressed in schema.prisma, so this is hand-written and stays out-of-band.
--
-- PENDING is excluded because it means "a customer placed this and nobody has
-- accepted it yet". Several guests can scan the same table's QR before staff
-- touch any of them, so PENDING orders legitimately coexist — the real cafe
-- database has a table holding three. They occupy the table only once accepted,
-- at which point they leave PENDING and the constraint applies.
--
-- Without this exclusion the index cannot be created against real data at all.
CREATE UNIQUE INDEX "orders_one_active_per_table"
  ON "orders" ("table_id")
  WHERE "table_id" IS NOT NULL
    AND "order_status" NOT IN ('CLOSED', 'CANCELLED', 'PENDING');
