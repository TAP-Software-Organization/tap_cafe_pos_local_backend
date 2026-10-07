-- The cafe's TikTok handle, next to Instagram (admin Settings, cafe page).
-- `branches` syncs both ways: the POS box has the same migration (same name);
-- until a box has it, the remote holds the column back (sync/box-schema.ts).
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "tiktok" VARCHAR(120);
