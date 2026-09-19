-- Courier / delivery workflow: extend the delivery sub-status vocabulary and
-- bring couriers + deliveries into CDC sync so an assignment made on one node
-- (local POS or remote dashboard) reaches the other, and the mobile courier's
-- accept/reject/start/location flow reflects everywhere.
--
-- DeliveryStatus gains a directed-assignment lifecycle on top of the old
-- ASSIGNED/PICKED_UP/DELIVERED/FAILED: PENDING_ACCEPTANCE (assigned, awaiting the
-- courier's yes/no), REJECTED (freed for reassignment), ON_THE_ROAD (started,
-- streaming GPS + ETA). OrderStatus stays coarse (READY→OUT_FOR_DELIVERY→
-- DELIVERED) — the delivery sub-status is what the customer and POS present.
--
-- ADD VALUE is not used within this migration, so it is safe inside Prisma's
-- migration transaction (PG12+); the new values become usable after commit.
ALTER TYPE "DeliveryStatus" ADD VALUE IF NOT EXISTS 'PENDING_ACCEPTANCE';
ALTER TYPE "DeliveryStatus" ADD VALUE IF NOT EXISTS 'REJECTED';
ALTER TYPE "DeliveryStatus" ADD VALUE IF NOT EXISTS 'ON_THE_ROAD';

-- Resolve a deliveries row to its branch via its order, exactly like order_items.
-- Without this, deliveries (no branch_id column) fall through to ELSE NULL and
-- broadcast to every branch — a courier assignment for one cafe would be pushed
-- at all of them and jam their queues on the missing parent order. couriers do
-- carry branch_id and resolve via the first branch_id check, so no case needed.
CREATE OR REPLACE FUNCTION sync_row_branch(p_table text, p_payload jsonb)
RETURNS uuid AS $fn$
DECLARE v uuid;
BEGIN
  IF p_payload IS NULL THEN RETURN NULL; END IF;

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
    WHEN 'deliveries' THEN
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

    ELSE v := NULL;
  END CASE;

  RETURN v;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql STABLE;

-- Bring couriers + deliveries into CDC. sync_attach drops-then-creates, so this
-- is idempotent. couriers are branch-scoped (branch_id); deliveries resolve via
-- the case added above.
SELECT sync_attach('couriers');
SELECT sync_attach('deliveries');
