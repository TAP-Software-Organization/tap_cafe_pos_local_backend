-- Restaurant name, description and address per language (TAPeatit A-06 / A-07).
-- One additive JSON column rather than nine text ones: the same shape dishes
-- already use, and a single thing to keep in parity with the POS box.
--
-- `branches` syncs both ways, so the remote (tap_cafe_pos_backend) carries the
-- identical migration; deploy this box side first so remote writes apply.
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "translations" JSONB NOT NULL DEFAULT '{}';
