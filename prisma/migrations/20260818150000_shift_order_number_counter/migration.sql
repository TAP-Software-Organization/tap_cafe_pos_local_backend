-- Order numbers were allocated with `count(orders in shift) + 1` read outside
-- any transaction, and nothing enforced uniqueness. Two waiters submitting at
-- once both read N and both wrote N+1, so one shift could hold two "#7" and
-- the kitchen had no way to tell them apart.
--
-- Replace the count with a counter on the shift row. Incrementing it takes a
-- row lock, so concurrent creates serialise on that one row and each walks
-- away with its own number.

ALTER TABLE "shifts"
  ADD COLUMN "last_order_number" INTEGER NOT NULL DEFAULT 0;

-- Any duplicates already in the data would block the unique index below. Keep
-- the oldest order on the contested number — it is the one likely already
-- printed on a receipt — and move the rest above the shift's current maximum.
WITH ranked AS (
  SELECT
    "id",
    "shift_id",
    ROW_NUMBER() OVER (
      PARTITION BY "shift_id", "order_number"
      ORDER BY "created_at", "id"
    ) AS dup_rank
  FROM "orders"
),
shift_max AS (
  SELECT "shift_id", MAX("order_number") AS max_number
  FROM "orders"
  GROUP BY "shift_id"
),
renumbered AS (
  SELECT
    r."id",
    sm.max_number
      + ROW_NUMBER() OVER (PARTITION BY r."shift_id" ORDER BY r."id") AS new_number
  FROM ranked r
  JOIN shift_max sm ON sm."shift_id" = r."shift_id"
  WHERE r.dup_rank > 1
)
UPDATE "orders" o
   SET "order_number" = renumbered.new_number
  FROM renumbered
 WHERE renumbered."id" = o."id";

-- Seed each shift's counter from the numbers it has already handed out, so the
-- next order continues the sequence instead of restarting at 1.
UPDATE "shifts" s
   SET "last_order_number" = COALESCE(
     (SELECT MAX(o."order_number") FROM "orders" o WHERE o."shift_id" = s."id"),
     0
   );

CREATE UNIQUE INDEX "orders_shift_order_number"
  ON "orders" ("shift_id", "order_number");
