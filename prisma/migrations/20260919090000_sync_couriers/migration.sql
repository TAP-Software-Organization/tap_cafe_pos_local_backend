-- Couriers and their deliveries must sync.
--
-- The cloud console already manages couriers and assigns them to delivery
-- orders; the till could not see any of it, because neither table was in the
-- CDC set. A till showed "Delivery" orders with nobody attached while the
-- cloud showed a courier on the way with the same order number.
--
-- couriers carries branch_id, so it scopes itself. deliveries does not: it
-- hangs off the order, and an unresolved row would broadcast to every branch —
-- so teach sync_row_branch to follow the order, the same way order_items and
-- the rest of the order's children already do.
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

    WHEN 'deliveries' THEN
      SELECT o.branch_id INTO v FROM orders o WHERE o.id = (p_payload->>'order_id')::uuid;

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

    -- tenants, branches, users, roles, permissions, role_permissions, images,
    -- app_customers: shared across the estate, so they stay branch-agnostic.
    ELSE v := NULL;
  END CASE;

  RETURN v;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql STABLE;

-- sync_attach() drops-then-creates, so this is idempotent.
SELECT sync_attach(t) FROM unnest(ARRAY['couriers', 'deliveries']) AS t;
