-- Order rows *within* a table that references itself.
--
-- The earlier ordering fix sorted tables by their foreign keys but skipped
-- self-references, on the reasoning that a category's parent_category_id
-- resolves inside its own table. It does — but not at any particular moment.
-- Bootstrap emits a table's rows in whatever order the heap returns them, so a
-- child can reach the peer before its parent and fail the very constraint that
-- was assumed safe. Real data hit it on tables.parent_table_id; categories and
-- images carry the same shape.
--
-- Rows in such tables are now emitted parents-first, by depth along the
-- self-reference. A cycle (which the schema does not permit but the data could
-- contain) is capped rather than recursed forever, and anything unreachable
-- still ships, at the end.

CREATE OR REPLACE FUNCTION sync_bootstrap() RETURNS int AS $fn$
DECLARE r record; v_pk text[]; total int := 0; cnt int; v_self text;
BEGIN
  FOR r IN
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
      WHERE d.d < 32
    ),
    ranked AS (SELECT tbl, max(d) AS d FROM depth GROUP BY tbl)
    SELECT s.tbl, COALESCE(ranked.d, 99) AS d
    FROM syncable s
    LEFT JOIN ranked ON ranked.tbl = s.tbl
    ORDER BY d, s.tbl
  LOOP
    v_pk := sync_pk_cols(r.tbl);

    -- The column, if any, by which this table points at itself.
    SELECT a.attname INTO v_self
    FROM pg_constraint con
    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
    WHERE con.contype = 'f'
      AND con.conrelid = r.tbl::regclass
      AND con.confrelid = con.conrelid
      AND array_length(con.conkey, 1) = 1
    LIMIT 1;

    IF v_self IS NULL THEN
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
        INSERT INTO sync_outbox(table_name, row_pk, op, payload, row_version, origin, occurred_at, branch_id)
        SELECT %2$L, src.row_pk, 'INSERT', src.payload, 1, 'local', now(),
               sync_row_branch(%2$L, src.payload)
        FROM src JOIN ins_state USING (row_pk)
      $q$, v_pk, r.tbl);
    ELSE
      -- Parents first, then each generation of children.
      EXECUTE format($q$
        WITH RECURSIVE tree AS (
          SELECT t.*, 0 AS lvl FROM %2$I t WHERE t.%3$I IS NULL
          UNION ALL
          SELECT t.*, tr.lvl + 1 FROM %2$I t JOIN tree tr ON t.%3$I = tr.id
          WHERE tr.lvl < 32
        ), ordered AS (
          SELECT to_jsonb(x) - 'lvl' AS payload, x.lvl
          FROM (SELECT * FROM tree) x
          UNION ALL
          -- Anything a cycle left unreachable still ships, last.
          SELECT to_jsonb(t), 99 FROM %2$I t
          WHERE NOT EXISTS (SELECT 1 FROM tree tr WHERE tr.id = t.id)
        ), src AS (
          SELECT sync_pick(payload, %1$L::text[]) AS row_pk, payload, lvl
          FROM ordered ORDER BY lvl
        ), ins_state AS (
          INSERT INTO sync_row_state(table_name, row_pk, row_version, updated_at, origin)
          SELECT %2$L, row_pk, 1, now(), 'local' FROM src
          ON CONFLICT (table_name, row_pk) DO NOTHING
          RETURNING row_pk
        )
        INSERT INTO sync_outbox(table_name, row_pk, op, payload, row_version, origin, occurred_at, branch_id)
        SELECT %2$L, src.row_pk, 'INSERT', src.payload, 1, 'local', now(),
               sync_row_branch(%2$L, src.payload)
        FROM src JOIN ins_state USING (row_pk)
        ORDER BY src.lvl
      $q$, v_pk, r.tbl, v_self);
    END IF;

    GET DIAGNOSTICS cnt = ROW_COUNT;
    total := total + cnt;
  END LOOP;
  RETURN total;
END;
$fn$ LANGUAGE plpgsql;
