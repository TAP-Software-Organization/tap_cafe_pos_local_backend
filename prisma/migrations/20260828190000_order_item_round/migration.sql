-- Which trip to the table a line belongs to. A guest orders a burger and a
-- mojito, eats, then orders cake and tea: two rounds, shown as two groups on
-- every screen that lists the order.
ALTER TABLE "order_items" ADD COLUMN "round_number" INTEGER NOT NULL DEFAULT 1;

-- Existing orders get their rounds back from when the lines were created:
-- everything inserted in the same second was one submission.
WITH rounds AS (
  SELECT id,
         DENSE_RANK() OVER (
           PARTITION BY order_id
           ORDER BY date_trunc('second', created_at)
         ) AS round
  FROM "order_items"
)
UPDATE "order_items" i
SET "round_number" = r.round
FROM rounds r
WHERE r.id = i.id;
