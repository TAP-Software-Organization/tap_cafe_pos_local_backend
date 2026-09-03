-- Bootstrap must enqueue parents before children.
--
-- sync_bootstrap() walked the syncable tables in catalog order, so a child row
-- could reach the peer before the row it references. On a real cafe the first
-- casualty was role_permissions arriving before permissions: the peer rejected
-- it with a foreign-key violation and, because the engine advances only through
-- what actually applied, the whole queue stopped behind it. Every onboarding
-- would have hit this.
--
-- Steady-state replication was never affected — a transaction cannot insert a
-- child before its parent, so outbox id order already encodes causality. Only
-- the initial dump, which invents an order, needed one.

CREATE OR REPLACE FUNCTION sync_bootstrap() RETURNS int AS $fn$
DECLARE r record; v_pk text[]; total int := 0; cnt int;
BEGIN
  FOR r IN
    -- Depth = longest chain of foreign keys from a table with no syncable
    -- parent. Self-references are ignored (a category's parent_category_id is
    -- satisfied within the same table), and anything left unranked — a cycle,
    -- or a table only reachable through one — sorts last rather than being
    -- dropped, so it is still shipped even if its order is imperfect.
    WITH RECURSIVE syncable AS (
      SELECT c.oid, c.relname::text AS tbl
      FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
      WHERE tg.tgname = 'zz_sync_capture' AND NOT tg.tgisinternal
    ),
    fk AS (
      SELECT con.conrelid AS child, con.confrelid AS parent
      FROM pg_constraint con
      WHERE con.contype = 'f'
        AND con.conrelid <> con.confrelid
        AND con.conrelid IN (SELECT oid FROM syncable)
        AND con.confrelid IN (SELECT oid FROM syncable)
    ),
    depth AS (
      SELECT s.oid, s.tbl, 0 AS d
      FROM syncable s
      WHERE NOT EXISTS (SELECT 1 FROM fk WHERE fk.child = s.oid)
      UNION ALL
      SELECT s.oid, s.tbl, d.d + 1
      FROM syncable s
      JOIN fk ON fk.child = s.oid
      JOIN depth d ON d.oid = fk.parent
      WHERE d.d < 32  -- guard against a cycle recursing forever
    ),
    ranked AS (
      SELECT tbl, max(d) AS d FROM depth GROUP BY tbl
    )
    SELECT s.tbl, COALESCE(ranked.d, 99) AS d
    FROM syncable s
    LEFT JOIN ranked ON ranked.tbl = s.tbl
    ORDER BY d, s.tbl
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
