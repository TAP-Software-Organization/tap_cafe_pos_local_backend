-- Resolve which branch a row belongs to, including rows that do not say so.
--
-- The downstream pull is branch-scoped by matching payload->>'branch_id', and
-- everything without that column was served to every branch on the assumption
-- that such rows are branch-agnostic. That holds for genuinely shared tables —
-- permissions, roles, tenants — but 21 of the 34 syncable tables have no
-- branch_id, and most of them are children: promotion_targets, order_items and
-- the whole order_item_* chain, combo slots, the join tables.
--
-- Broadcasting a child is worse than noisy, it is broken: the row references a
-- parent the receiving cafe does not have, the foreign key fails, and because
-- the engine advances only through what applied, that cafe's queue stops. Which
-- is exactly what happened the first time this ran against real data — 270
-- promotion_targets belonging to other cafes were pushed at one branch.
--
-- So each child is mapped to the parent that owns a branch. Tables left
-- unmapped return NULL and keep the old broadcast behaviour, which is correct
-- for the genuinely shared ones.

CREATE OR REPLACE FUNCTION sync_row_branch(p_table text, p_payload jsonb)
RETURNS uuid AS $fn$
DECLARE v uuid;
BEGIN
  IF p_payload IS NULL THEN RETURN NULL; END IF;

  -- The row says so itself.
  IF p_payload ? 'branch_id' THEN
    RETURN NULLIF(p_payload->>'branch_id', '')::uuid;
  END IF;

  CASE p_table
    WHEN 'tables' THEN
      SELECT h.branch_id INTO v FROM halls h WHERE h.id = (p_payload->>'hall_id')::uuid;
    WHEN 'waiter_table_assignments' THEN
      SELECT h.branch_id INTO v FROM tables t JOIN halls h ON h.id = t.hall_id
       WHERE t.id = (p_payload->>'table_id')::uuid;

    WHEN 'order_items' THEN
      SELECT o.branch_id INTO v FROM orders o WHERE o.id = (p_payload->>'order_id')::uuid;
    WHEN 'order_promotions' THEN
      SELECT o.branch_id INTO v FROM orders o WHERE o.id = (p_payload->>'order_id')::uuid;
    WHEN 'order_item_extras' THEN
      SELECT o.branch_id INTO v FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE oi.id = (p_payload->>'order_item_id')::uuid;
    WHEN 'order_item_combo_slots' THEN
      SELECT o.branch_id INTO v FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE oi.id = (p_payload->>'order_item_id')::uuid;
    WHEN 'order_item_combo_slot_options' THEN
      SELECT o.branch_id INTO v FROM order_item_combo_slots s
        JOIN order_items oi ON oi.id = s.order_item_id
        JOIN orders o ON o.id = oi.order_id
       WHERE s.id = (p_payload->>'order_item_combo_slot_id')::uuid;
    WHEN 'order_item_combo_slot_option_extras' THEN
      SELECT o.branch_id INTO v FROM order_item_combo_slot_options op
        JOIN order_item_combo_slots s ON s.id = op.order_item_combo_slot_id
        JOIN order_items oi ON oi.id = s.order_item_id
        JOIN orders o ON o.id = oi.order_id
       WHERE op.id = (p_payload->>'order_item_combo_slot_option_id')::uuid;

    WHEN 'promotion_targets' THEN
      SELECT p.branch_id INTO v FROM promotions p WHERE p.id = (p_payload->>'promotion_id')::uuid;

    WHEN 'combo_slots' THEN
      SELECT c.branch_id INTO v FROM combos c WHERE c.id = (p_payload->>'combo_id')::uuid;
    WHEN 'combo_categories' THEN
      SELECT c.branch_id INTO v FROM combos c WHERE c.id = (p_payload->>'combo_id')::uuid;
    WHEN 'combo_slot_options' THEN
      SELECT c.branch_id INTO v FROM combo_slots s JOIN combos c ON c.id = s.combo_id
       WHERE s.id = (p_payload->>'combo_slot_id')::uuid;

    WHEN 'dish_categories' THEN
      SELECT d.branch_id INTO v FROM dishes d WHERE d.id = (p_payload->>'dish_id')::uuid;
    WHEN 'dishes_extras' THEN
      SELECT d.branch_id INTO v FROM dishes d WHERE d.id = (p_payload->>'dish_id')::uuid;

    -- tenants, branches, users, roles, permissions, role_permissions, images:
    -- shared across the estate, so they stay branch-agnostic.
    ELSE v := NULL;
  END CASE;

  RETURN v;
EXCEPTION WHEN others THEN
  -- A malformed or already-deleted reference must not take the feed down; an
  -- unresolved row falls back to the old broadcast behaviour.
  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql STABLE;

-- Resolve once at capture time rather than on every pull: the parent is
-- guaranteed to still exist in the same transaction as the write, which is not
-- true later for a DELETE, and it turns a per-serve subquery into a column read.
ALTER TABLE "sync_outbox" ADD COLUMN IF NOT EXISTS "branch_id" UUID;

CREATE INDEX IF NOT EXISTS "sync_outbox_branch_id_idx" ON "sync_outbox" ("branch_id", "id");

-- Backfill what is already queued.
UPDATE "sync_outbox" SET "branch_id" = sync_row_branch(table_name, payload)
 WHERE "branch_id" IS NULL AND payload IS NOT NULL;

-- Capture now records the branch alongside the row.
CREATE OR REPLACE FUNCTION sync_capture() RETURNS trigger AS $fn$
DECLARE
  v_pk text; v_rowjson jsonb; v_version int; v_node text; v_origin text; v_ts timestamptz;
  v_pkcols text[]; v_branch uuid;
BEGIN
  v_node   := coalesce(current_setting('sync.node', true), 'local');
  v_origin := coalesce(current_setting('sync.origin', true), v_node);
  v_ts     := clock_timestamp();

  v_pkcols  := sync_pk_cols(TG_TABLE_NAME);
  v_rowjson := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  v_pk      := sync_pick(v_rowjson, v_pkcols);

  INSERT INTO sync_row_state(table_name, row_pk, row_version, updated_at, origin)
  VALUES (TG_TABLE_NAME, v_pk, 1, v_ts, v_origin)
  ON CONFLICT (table_name, row_pk) DO UPDATE
    SET row_version = sync_row_state.row_version + 1, updated_at = v_ts, origin = v_origin
  RETURNING row_version INTO v_version;

  -- Only ship what this node authored; an applied peer change sets sync.origin
  -- to the peer and must not be echoed back.
  IF v_origin = v_node THEN
    v_branch := sync_row_branch(TG_TABLE_NAME,
                  CASE WHEN TG_OP = 'DELETE' THEN v_rowjson ELSE v_rowjson END);
    INSERT INTO sync_outbox(table_name, row_pk, op, payload, row_version, origin, occurred_at, branch_id)
    VALUES (TG_TABLE_NAME, v_pk, TG_OP,
            CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE v_rowjson END,
            v_version, v_origin, v_ts, v_branch);
    PERFORM pg_notify('sync_outbox', v_node);
  END IF;

  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql;
