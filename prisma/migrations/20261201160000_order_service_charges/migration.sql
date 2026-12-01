-- Услуги, применённые к заказу (1 Dec 2026).
--
-- Одна строка — одна услуга из справочника филиала, поставленная на этот
-- заказ: «VIP-комната 200 m», «Персонал — минус 20%». Справочник говорит, что
-- кафе умеет брать и снимать; эта таблица говорит, что оно взяло и сняло с
-- конкретного счёта.
--
-- Цена и название копируются снимком, как у строк заказа: переименованная или
-- подорожавшая услуга не должна переписывать вчерашний чек. `service_charge_id`
-- остаётся только ссылкой «откуда это взялось» и обнуляется, если строку
-- справочника удалили.
--
-- `amount` — ставка, какой её применили: манаты для FIXED, проценты для
-- PERCENT. `total` — во что она обошлась счёту, уже в деньгах и всегда
-- неотрицательная; знак несёт `direction`. Процент считается от еды после
-- акций — от той же базы, что и процент за обслуживание.
--
-- Внешний ключ к заказу настоящий, как у order_items и order_promotions:
-- порядок таблиц для синка задан (20260903140000_bootstrap_fk_order), и
-- строка не может приехать раньше своего заказа.
CREATE TABLE IF NOT EXISTS "order_service_charges" (
  "id"                UUID NOT NULL DEFAULT gen_random_uuid(),
  "order_id"          UUID NOT NULL,
  "service_charge_id" UUID,
  "name_snapshot"     VARCHAR(120) NOT NULL,
  "name_ru_snapshot"  VARCHAR(120),
  "name_tm_snapshot"  VARCHAR(120),
  "name_tr_snapshot"  VARCHAR(120),
  "direction"         VARCHAR(16) NOT NULL DEFAULT 'CHARGE',
  "charge_type"       VARCHAR(16) NOT NULL DEFAULT 'FIXED',
  "amount"            DECIMAL(10, 2) NOT NULL DEFAULT 0,
  "total"             DECIMAL(10, 2) NOT NULL DEFAULT 0,
  "created_by"        UUID,
  "created_at"        TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"        TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "order_service_charges_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "order_service_charges_direction_check"
    CHECK ("direction" IN ('CHARGE', 'DISCOUNT')),
  CONSTRAINT "order_service_charges_type_check"
    CHECK ("charge_type" IN ('FIXED', 'PERCENT')),
  CONSTRAINT "order_service_charges_amount_check" CHECK ("amount" >= 0),
  CONSTRAINT "order_service_charges_total_check" CHECK ("total" >= 0),
  CONSTRAINT "order_service_charges_percent_check"
    CHECK ("charge_type" <> 'PERCENT' OR "amount" <= 100)
);

ALTER TABLE "order_service_charges" DROP CONSTRAINT IF EXISTS "order_service_charges_order_id_fkey";
ALTER TABLE "order_service_charges" ADD CONSTRAINT "order_service_charges_order_id_fkey"
  FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "order_service_charges" DROP CONSTRAINT IF EXISTS "order_service_charges_service_charge_id_fkey";
ALTER TABLE "order_service_charges" ADD CONSTRAINT "order_service_charges_service_charge_id_fkey"
  FOREIGN KEY ("service_charge_id") REFERENCES "service_charges"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Счёт читает свои услуги; больше их никто не ищет.
CREATE INDEX IF NOT EXISTS "order_service_charges_order_idx"
  ON "order_service_charges"("order_id");

-- Capture. Ветку филиала sync_row_branch берёт через заказ, как у
-- order_items и order_promotions.
SELECT sync_attach('order_service_charges');

-- Ветка филиала для нового потомка заказа.
--
-- Без этой строки sync_row_branch вернул бы для order_service_charges NULL, и
-- строка поехала бы веерной рассылкой всем филиалам — ровно та авария, ради
-- которой функцию и завели: чужой филиал не имеет этого заказа, внешний ключ
-- не проходит, и его очередь встаёт.
--
-- Функция переписана целиком, потому что в SQL нельзя дописать ветку в CASE;
-- остальное в ней слово в слово как было в 20261013140000_sync_dish_variants.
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
    WHEN 'order_service_charges' THEN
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
    WHEN 'dish_variants' THEN
      SELECT d.branch_id INTO v FROM dishes d WHERE d.id = (p_payload->>'dish_id')::uuid;

    -- tenants, branches, users, roles, permissions, role_permissions, images,
    -- app_customers: shared across the estate, so they stay branch-agnostic.
    ELSE v := NULL;
  END CASE;

  RETURN v;
EXCEPTION WHEN others THEN
  -- A malformed or already-deleted reference must not take the feed down; an
  -- unresolved row falls back to the old broadcast behaviour.
  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql STABLE;
