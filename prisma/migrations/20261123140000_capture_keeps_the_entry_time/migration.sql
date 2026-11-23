-- Capture stamps a row with when the change happened, not when we applied it.
--
-- The box's half of the same fix; the server has its own, because the two
-- sync_capture functions differ (the server captures every author, the box
-- only its own writes).
--
-- What broke. The applier names the moment a change was made —
-- `set_config('sync.updated_at', entry.occurred_at)` — and sync_capture was
-- written to honour it (20260809230000_add_sync_engine):
--
--   v_ts := COALESCE(NULLIF(current_setting('sync.updated_at', true), '')::timestamptz, now());
--
-- On 3 September 20260903180000_branch_scope_children rewrote the function
-- for branch scope and lost that line: v_ts became clock_timestamp() for
-- every write, on both sides.
--
-- What it costs. `sync_row_state.updated_at` is the clock last-write-wins
-- compares against. Stamped at apply time, a row applied today is "newer"
-- than every change that happened before today, so the next entry for that
-- row reads as an older duplicate and is skipped. Ordinary running hides it:
-- two changes are further apart than a change and its apply. A replay does
-- not — the first entry lands, stamps the row with today, and the rest are
-- dropped as stale.
--
-- On the box this is the pull side: a backlog of server rows replayed after
-- an outage would land only its first entry per row.
--
-- The fix is the line that was lost; the rest is the function as
-- 20260915090000_capture_origin_empty left it.

CREATE OR REPLACE FUNCTION sync_capture() RETURNS trigger AS $fn$
DECLARE
  v_pk text; v_rowjson jsonb; v_version int; v_node text; v_origin text; v_ts timestamptz;
  v_pkcols text[]; v_branch uuid;
BEGIN
  v_node   := coalesce(nullif(current_setting('sync.node', true), ''), 'local');
  v_origin := coalesce(nullif(current_setting('sync.origin', true), ''), v_node);
  -- Время события, когда его назвали, и часы — когда нет. Своя запись
  -- настройки не ставит и получает clock_timestamp(), как и раньше.
  v_ts     := COALESCE(NULLIF(current_setting('sync.updated_at', true), '')::timestamptz, clock_timestamp());

  v_pkcols  := sync_pk_cols(TG_TABLE_NAME);
  v_rowjson := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  v_pk      := sync_pick(v_rowjson, v_pkcols);

  INSERT INTO sync_row_state(table_name, row_pk, row_version, updated_at, origin)
  VALUES (TG_TABLE_NAME, v_pk, 1, v_ts, v_origin)
  ON CONFLICT (table_name, row_pk) DO UPDATE
    SET row_version = sync_row_state.row_version + 1, updated_at = v_ts, origin = v_origin
  RETURNING row_version INTO v_version;

  IF v_origin = v_node THEN
    v_branch := sync_row_branch(TG_TABLE_NAME, v_rowjson);
    INSERT INTO sync_outbox(table_name, row_pk, op, payload, row_version, origin, occurred_at, branch_id)
    VALUES (TG_TABLE_NAME, v_pk, TG_OP,
            CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE v_rowjson END,
            v_version, v_origin, v_ts, v_branch);
    PERFORM pg_notify('sync_outbox', v_node);
  END IF;

  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql;
