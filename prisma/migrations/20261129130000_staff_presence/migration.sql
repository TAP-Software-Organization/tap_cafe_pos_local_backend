-- Рабочее время сотрудников (карточка #171, 29 Nov 2026).
--
-- One row is one stretch of time a person was at work in one branch. The box
-- writes them from what it already sees: an app signed in as that person
-- talks to the box (a socket, or any request with the person's token), and
-- the box is reachable only from the cafe's own network. The first sign of
-- life opens a stretch, silence for more than 15 minutes closes it at the
-- last sign of life, and a gap shorter than that is the same stretch.
--
-- Two writers, never on the same row:
--   * the box writes `auto` (presence) and `manual` (the «Пришёл» / «Ушёл»
--     buttons) rows, and only ever its own;
--   * the cafe admin in the cloud writes `edited` rows. An admin who corrects
--     a box row does not touch it: the correction is a new row naming the
--     box row in `replaces_id`, and a deletion is such a row with
--     `deleted_at` set. A box that keeps extending the row it is tracking
--     can therefore never overwrite an admin's correction by last-write-wins,
--     and the original stays as the journal of what was measured.
--
-- `last_seen_at` is the latest sign of life the box has written; while
-- `ended_at` is null the stretch is open. The box writes it every couple of
-- minutes, not on every request, so an open stretch is at most that far
-- behind. A stretch the box never closed (power cut) ends at `last_seen_at`.
--
-- No foreign key to `users`: `users` is synced and a key would park a row
-- that arrives before its person. `replaces_id` and `edited_by` are plain
-- ids for the same reason. The only key is to `branches`, whose deletion a
-- box cannot push (`CLOUD_OWNED_COLUMNS` in push-scope.ts). `source` is a
-- checked varchar, not an enum, so a later kind of row is a CHECK change
-- rather than an enum value a box would fail on with 22P02.
CREATE TABLE IF NOT EXISTS "staff_presence" (
  "id"           UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"    UUID NOT NULL,
  "user_id"      UUID NOT NULL,
  "started_at"   TIMESTAMPTZ(6) NOT NULL,
  "last_seen_at" TIMESTAMPTZ(6) NOT NULL,
  "ended_at"     TIMESTAMPTZ(6),
  "source"       VARCHAR(16) NOT NULL DEFAULT 'auto',
  "replaces_id"  UUID,
  "edited_by"    UUID,
  "note"         VARCHAR(400),
  "deleted_at"   TIMESTAMPTZ(6),
  "created_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "staff_presence_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "staff_presence_source_check" CHECK ("source" IN ('auto', 'manual', 'edited')),
  CONSTRAINT "staff_presence_order_check" CHECK ("ended_at" IS NULL OR "ended_at" >= "started_at")
);

ALTER TABLE "staff_presence" DROP CONSTRAINT IF EXISTS "staff_presence_branch_id_fkey";
ALTER TABLE "staff_presence" ADD CONSTRAINT "staff_presence_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The month table reads a branch's rows by start; the box looks up one
-- person's open stretch.
CREATE INDEX IF NOT EXISTS "staff_presence_branch_started_idx"
  ON "staff_presence"("branch_id", "started_at");
CREATE INDEX IF NOT EXISTS "staff_presence_user_idx"
  ON "staff_presence"("user_id", "started_at");

-- Capture. The table carries branch_id, so sync_row_branch resolves it by its
-- first rule, and push-scope needs no rule of its own.
SELECT sync_attach('staff_presence');
