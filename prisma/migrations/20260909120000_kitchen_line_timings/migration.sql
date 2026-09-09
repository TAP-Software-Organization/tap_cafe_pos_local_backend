-- When a cook took a line, and when they put it up. The status already said
-- where a dish is; a pass also asks how long it has been standing there.
ALTER TABLE "order_items"
  ADD COLUMN "kitchen_started_at" TIMESTAMPTZ(6),
  ADD COLUMN "kitchen_ready_at" TIMESTAMPTZ(6);
