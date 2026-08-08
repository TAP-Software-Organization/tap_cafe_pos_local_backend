-- =====================================================================
-- SYNC ENGINE — transactional-outbox CDC for bidirectional LWW sync.
-- Additive only: existing domain tables are NOT modified.
--
-- A single generic trigger `sync_capture()` is attached to every syncable
-- table. On any INSERT/UPDATE/DELETE it, in the SAME transaction as the
-- write: (1) discovers the table's primary key from the catalog, (2) bumps
-- row_version + records the LWW clock in sync_row_state, (3) appends the full
-- post-write row to sync_outbox (only for writes THIS node authored), and
-- (4) pg_notify's so the SyncModule drains immediately.
--
-- Applying a peer's change wraps the write in set_config('sync.origin', <peer>)
-- so the trigger tags it foreign and does NOT re-enqueue it (no echo loop),
-- and set_config('sync.updated_at', <peer occurred_at>) so the LWW clock
-- reflects author time, not apply time.
-- =====================================================================

-- 1) Tables ------------------------------------------------------------
CREATE TABLE "sync_outbox" (
    "id" BIGSERIAL NOT NULL,
    "table_name" TEXT NOT NULL,
    "row_pk" TEXT NOT NULL,
    "op" TEXT NOT NULL,
    "payload" JSONB,
    "row_version" INTEGER NOT NULL,
    "origin" TEXT NOT NULL,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "synced_at" TIMESTAMPTZ(6),
    CONSTRAINT "sync_outbox_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "sync_row_state" (
    "table_name" TEXT NOT NULL,
    "row_pk" TEXT NOT NULL,
    "row_version" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "origin" TEXT NOT NULL DEFAULT 'local',
    CONSTRAINT "sync_row_state_pkey" PRIMARY KEY ("table_name","row_pk")
);

CREATE TABLE "sync_conflicts" (
    "id" BIGSERIAL NOT NULL,
    "table_name" TEXT NOT NULL,
    "row_pk" TEXT NOT NULL,
    "losing_origin" TEXT NOT NULL,
    "losing_op" TEXT NOT NULL,
    "losing_payload" JSONB,
    "losing_updated_at" TIMESTAMPTZ(6),
    "winning_updated_at" TIMESTAMPTZ(6),
    "detected_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" TEXT,
    CONSTRAINT "sync_conflicts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "sync_state" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "last_pulled_cursor" BIGINT NOT NULL DEFAULT 0,
    "last_pushed_id" BIGINT NOT NULL DEFAULT 0,
    "online" BOOLEAN NOT NULL DEFAULT false,
    "last_online_at" TIMESTAMPTZ(6),
    "last_push_at" TIMESTAMPTZ(6),
    "last_pull_at" TIMESTAMPTZ(6),
    "pending_outbox" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sync_state_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "sync_outbox_synced_at_id_idx" ON "sync_outbox"("synced_at", "id");
CREATE INDEX "sync_outbox_origin_id_idx" ON "sync_outbox"("origin", "id");
CREATE INDEX "sync_conflicts_table_name_row_pk_idx" ON "sync_conflicts"("table_name", "row_pk");

-- 2) Node identity -----------------------------------------------------
-- Each database labels the writes it authors. Local nodes use 'local';
-- the remote migration sets 'remote'. ALTER DATABASE affects new sessions;
-- set_config covers the current one.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET sync.node = %L', current_database(), 'local');
END $$;
SELECT set_config('sync.node', 'local', false);

-- 3) Catalog helpers ---------------------------------------------------
-- Primary-key column names for a table, in index order.
CREATE OR REPLACE FUNCTION sync_pk_cols(p_table text) RETURNS text[] AS $fn$
  SELECT array_agg(a.attname::text ORDER BY x.ord)
  FROM pg_index i
  CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS x(attnum, ord)
  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = x.attnum
  WHERE i.indrelid = p_table::regclass AND i.indisprimary;
$fn$ LANGUAGE sql STABLE;

-- Canonical text form of the primary key ({"id":"…"} or composite),
-- normalized by jsonb (sorted keys) so both nodes produce identical strings.
CREATE OR REPLACE FUNCTION sync_pick(obj jsonb, keys text[]) RETURNS text AS $fn$
  SELECT COALESCE(jsonb_object_agg(k, obj->k), '{}'::jsonb)::text
  FROM unnest(keys) AS k;
$fn$ LANGUAGE sql IMMUTABLE;

-- 4) Apply functions (used by the SyncModule when writing a peer change) --
-- Upsert a full row from its jsonb payload with exact column typing.
CREATE OR REPLACE FUNCTION sync_apply_upsert(p_table text, p_payload jsonb) RETURNS void AS $fn$
DECLARE
  v_pk   text[] := sync_pk_cols(p_table);
  v_cols text;
  v_set  text;
  v_pkc  text;
BEGIN
  SELECT string_agg(format('%I', key), ', ') INTO v_cols
    FROM jsonb_object_keys(p_payload) AS key;
  SELECT string_agg(format('%I = EXCLUDED.%I', key, key), ', ') INTO v_set
    FROM jsonb_object_keys(p_payload) AS key
    WHERE key <> ALL (v_pk);
  SELECT string_agg(format('%I', c), ', ') INTO v_pkc FROM unnest(v_pk) AS c;

  IF v_set IS NULL THEN
    EXECUTE format(
      'INSERT INTO %I (%s) SELECT %s FROM jsonb_populate_record(NULL::%I, $1) ON CONFLICT (%s) DO NOTHING',
      p_table, v_cols, v_cols, p_table, v_pkc) USING p_payload;
  ELSE
    EXECUTE format(
      'INSERT INTO %I (%s) SELECT %s FROM jsonb_populate_record(NULL::%I, $1) ON CONFLICT (%s) DO UPDATE SET %s',
      p_table, v_cols, v_cols, p_table, v_pkc, v_set) USING p_payload;
  END IF;
END;
$fn$ LANGUAGE plpgsql;

-- Delete a row by its primary-key jsonb.
CREATE OR REPLACE FUNCTION sync_apply_delete(p_table text, p_pk jsonb) RETURNS void AS $fn$
DECLARE v_where text;
BEGIN
  SELECT string_agg(format('%I = %L', key, p_pk->>key), ' AND ') INTO v_where
    FROM jsonb_object_keys(p_pk) AS key;
  IF v_where IS NULL THEN RETURN; END IF;
  EXECUTE format('DELETE FROM %I WHERE %s', p_table, v_where);
END;
$fn$ LANGUAGE plpgsql;

-- 5) Capture trigger ---------------------------------------------------
CREATE OR REPLACE FUNCTION sync_capture() RETURNS trigger AS $fn$
DECLARE
  v_node    text := COALESCE(NULLIF(current_setting('sync.node', true), ''), 'local');
  v_origin  text := COALESCE(NULLIF(current_setting('sync.origin', true), ''), v_node);
  v_ts      timestamptz := COALESCE(NULLIF(current_setting('sync.updated_at', true), '')::timestamptz, now());
  v_keys    text[] := sync_pk_cols(TG_TABLE_NAME);
  v_rowjson jsonb;
  v_pk      text;
  v_version int;
BEGIN
  IF TG_OP = 'DELETE' THEN v_rowjson := to_jsonb(OLD); ELSE v_rowjson := to_jsonb(NEW); END IF;
  v_pk := sync_pick(v_rowjson, v_keys);

  INSERT INTO sync_row_state(table_name, row_pk, row_version, updated_at, origin)
  VALUES (TG_TABLE_NAME, v_pk, 1, v_ts, v_origin)
  ON CONFLICT (table_name, row_pk) DO UPDATE
    SET row_version = sync_row_state.row_version + 1,
        updated_at  = EXCLUDED.updated_at,
        origin      = EXCLUDED.origin
  RETURNING row_version INTO v_version;

  -- Only enqueue writes THIS node authored; applied peer writes are skipped.
  IF v_origin = v_node THEN
    INSERT INTO sync_outbox(table_name, row_pk, op, payload, row_version, origin, occurred_at)
    VALUES (TG_TABLE_NAME, v_pk, TG_OP,
            CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE v_rowjson END,
            v_version, v_origin, v_ts);
    PERFORM pg_notify('sync_outbox', v_node);
  END IF;

  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql;

-- 6) (Re)attach helper -------------------------------------------------
CREATE OR REPLACE FUNCTION sync_attach(p_table text) RETURNS void AS $fn$
BEGIN
  EXECUTE format('DROP TRIGGER IF EXISTS zz_sync_capture ON %I', p_table);
  EXECUTE format('CREATE TRIGGER zz_sync_capture AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION sync_capture()', p_table);
END;
$fn$ LANGUAGE plpgsql;

-- 7) Bootstrap: enqueue every existing row of syncable tables not yet
-- tracked (used for the initial full sync of a pre-populated database).
CREATE OR REPLACE FUNCTION sync_bootstrap() RETURNS int AS $fn$
DECLARE r record; v_pk text[]; total int := 0; cnt int;
BEGIN
  FOR r IN
    SELECT c.relname::text AS tbl
    FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid
    WHERE tg.tgname = 'zz_sync_capture' AND NOT tg.tgisinternal
  LOOP
    v_pk := sync_pk_cols(r.tbl);
    EXECUTE format($q$
      WITH src AS (
        SELECT sync_pick(to_jsonb(t), %1$L::text[]) AS row_pk, to_jsonb(t) AS payload
        FROM %2$I t
      ), ins_state AS (
        INSERT INTO sync_row_state(table_name, row_pk, row_version, updated_at, origin)
        SELECT %2$L, row_pk, 1, now(), 'local' FROM src
        ON CONFLICT (table_name, row_pk) DO NOTHING
        RETURNING row_pk
      )
      INSERT INTO sync_outbox(table_name, row_pk, op, payload, row_version, origin, occurred_at)
      SELECT %2$L, src.row_pk, 'INSERT', src.payload, 1, 'local', now()
      FROM src JOIN ins_state USING (row_pk)
    $q$, v_pk, r.tbl);
    GET DIAGNOSTICS cnt = ROW_COUNT;
    total := total + cnt;
  END LOOP;
  RETURN total;
END;
$fn$ LANGUAGE plpgsql;

-- 8) Attach to the tables + menu domain (first sync coverage) ----------
SELECT sync_attach(t) FROM unnest(ARRAY[
  'halls','tables','table_calls','waiter_table_assignments',
  'categories','images','dishes','extras','dishes_extras','dish_categories',
  'combos','combo_categories','combo_slots','combo_slot_options',
  'kitchen_stations','promotions','promotion_targets'
]) AS t;

-- 9) Singleton state row -----------------------------------------------
INSERT INTO sync_state (id) VALUES ('singleton') ON CONFLICT (id) DO NOTHING;
