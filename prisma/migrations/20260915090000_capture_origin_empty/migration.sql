-- current_setting(..., true) returns '' (not NULL) on a connection where a
-- transaction-local set_config has since ended, so the coalesce below kept the
-- empty string and every later write on that pooled connection was treated as
-- an applied peer change and never enqueued.
CREATE OR REPLACE FUNCTION sync_capture() RETURNS trigger AS $fn$
DECLARE
  v_pk text; v_rowjson jsonb; v_version int; v_node text; v_origin text; v_ts timestamptz;
  v_pkcols text[]; v_branch uuid;
BEGIN
  v_node   := coalesce(nullif(current_setting('sync.node', true), ''), 'local');
  v_origin := coalesce(nullif(current_setting('sync.origin', true), ''), v_node);
  v_ts     := clock_timestamp();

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
