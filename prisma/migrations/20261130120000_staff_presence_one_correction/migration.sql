-- Рабочее время (card #171, review 30 Nov 2026): one correction per box row.
--
-- The cafe admin corrects a box row by writing an `edited` row naming it in
-- `replaces_id`, and changes that same row on the next correction. Two admins
-- saving at once could both find none and write two; then which one counts
-- depends on the order rows come back in. One row per `replaces_id` makes the
-- second save a unique violation, which the gateway answers by finding the
-- first one and updating it.
--
-- Same on the box: rows with `replaces_id` reach it only from the cloud, one
-- per box row, so the index never refuses an applied row there. Partial, so
-- the box's own rows (no `replaces_id`) are not indexed at all.
CREATE UNIQUE INDEX IF NOT EXISTS "staff_presence_replaces_key"
  ON "staff_presence"("replaces_id")
  WHERE "replaces_id" IS NOT NULL;
