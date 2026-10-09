-- When the last sync error happened, not only what it was.
--
-- The server now collects a health report from every box (sync contract R7)
-- and decides from it whether a box is in trouble: an error inside the last
-- fifteen minutes marks it ERROR, an older one does not. Without a timestamp
-- the box can only say "something went wrong at some point", which is exactly
-- the kind of report that gets ignored.
--
-- Local bookkeeping, like the rest of sync_state: never synced, so the remote
-- needs no twin of this.

ALTER TABLE "sync_state" ADD COLUMN IF NOT EXISTS "last_error_at" TIMESTAMPTZ(6);
