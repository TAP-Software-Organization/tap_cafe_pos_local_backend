-- Entries apply refused, set aside so the queue behind them keeps moving.
--
-- Apply used to stop at the first failing entry and retry it forever, which
-- froze a cafe's entire feed — orders, payments, menu — behind one row, for
-- days: 42703 in September, 23505 on 7 October, 23503 on 8 October. Three
-- different causes, one outcome, because the queue is strictly ordered and a
-- row that cannot land blocks every row after it.
--
-- So a failing entry is parked here, the cursor moves past it, and it is
-- retried after every later batch and on every reconnect. Nothing is thrown
-- away: the whole entry is kept, with the error that refused it, so a human
-- can see what is stuck and the box can keep trying.
--
-- Local bookkeeping, like sync_outbox and sync_conflicts: never synced, and
-- wiped when the box is re-provisioned.

CREATE TABLE "sync_parked" (
    "id" BIGSERIAL NOT NULL,
    -- The peer's own outbox id for this change. Unique: the same entry coming
    -- round again is the same problem, so it bumps attempts rather than
    -- filling the table with copies.
    "entry_id" BIGINT NOT NULL,
    "table_name" TEXT NOT NULL,
    "row_pk" TEXT NOT NULL,
    "op" TEXT NOT NULL,
    "payload" JSONB,
    "row_version" INTEGER NOT NULL DEFAULT 1,
    "origin" TEXT NOT NULL,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL,
    -- SQLSTATE and text as Postgres reported them, kept verbatim: this is
    -- what someone reads at 9pm when a cafe says the till is wrong.
    "error_code" TEXT,
    "error_message" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "first_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sync_parked_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "sync_parked_entry_id_key" ON "sync_parked"("entry_id");
-- Retried oldest first, so a parent parked before its child is tried first.
CREATE INDEX "sync_parked_entry_id_idx" ON "sync_parked"("entry_id");
CREATE INDEX "sync_parked_table_row_idx" ON "sync_parked"("table_name", "row_pk");
