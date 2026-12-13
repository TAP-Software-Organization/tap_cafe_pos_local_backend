-- Время стола: бильярд и всё, что продаётся часами (Расул, 13 Dec 2026, кафе
-- «Altyn Billiard»: «на каждый стол нужен таймер, оплата по часам тоже идёт»).
-- Парная миграция: то же имя и тот же текст в tap_cafe_pos_backend и
-- tap_cafe_pos_local_backend.
--
-- Почему не блюдо «Час игры»: блюдо обязано иметь станцию печати и техкарту,
-- списывает склад и ложится в себестоимость. Время не печатают на кухню и
-- оно ничего не списывает, а в отчётах еда и время должны считаться отдельно.
--
-- Как это устроено:
--   * table_tariffs — цена часа. Правило: на филиал (зал и стол пусты), на
--     зал или на один стол; дни недели маской и окно времени суток. Вечер и
--     выходные дороже дня — это два правила, а не два поля. Стол, который ни
--     одно правило не накрывает, временем не торгует: таймера у него нет.
--   * table_sessions — сеанс: кто открыл, когда, оплаченное вперёд время,
--     пауза, перенос на другой стол, итог. Один незакрытый сеанс на стол —
--     частичный уникальный индекс.
--   * table_session_spans — отрезки сеанса по правилам: сеанс, перешедший с
--     дневной цены на вечернюю, виден в чеке двумя строками, и спор с гостем
--     решается цифрами, а не памятью кассира.
--   * order_service_charges.table_session_id — время попадает в счёт обычной
--     строкой услуги. Так оно само оказывается в оплате, возврате, долге,
--     закрытии смены и синке, а отчёт делит выручку на еду и время по этой
--     колонке. Процент за обслуживание считается от еды (order-pricing.ts:
--     база — subtotal после акций), поэтому на время он не встаёт.
--
-- Кто пишет (docs/SYNC-CONTRACT.md, R11):
--   table_tariffs       — обе стороны: кабинет владельца и касса своего
--                         филиала (как expenses). Цену вечера меняет
--                         администратор на кассе, не дожидаясь интернета.
--   table_sessions      — только бокс: время идёт там, где стол (R9).
--   table_session_spans — только бокс, вместе со своим сеансом.
--
-- Ни одного FK между синкаемыми таблицами, кроме branch_id → branches, как у
-- cash_desks (R2/R4): зал, стол, заказ, бронь и сотрудник — простые uuid.
-- Виды — varchar с CHECK, не enum.

CREATE TABLE IF NOT EXISTS "table_tariffs" (
  "id"               UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"        UUID NOT NULL,
  "name"             VARCHAR(120) NOT NULL,
  -- Чем уже правило, тем оно главнее: стол важнее зала, зал важнее филиала.
  "hall_id"          UUID,
  "table_id"         UUID,
  -- Дни недели битами ISO: 1 пн, 2 вт, 4 ср, 8 чт, 16 пт, 32 сб, 64 вс.
  "days_mask"        SMALLINT NOT NULL DEFAULT 127,
  -- Окно времени суток в минутах от полуночи. to_minute меньше или равен
  -- from_minute — окно переходит через полночь: ночной тариф 22:00–06:00.
  "from_minute"      SMALLINT NOT NULL DEFAULT 0,
  "to_minute"        SMALLINT NOT NULL DEFAULT 1440,
  "price_per_hour"   DECIMAL(10,2) NOT NULL DEFAULT 0,
  -- Минималка и шаг округления берутся у правила, которое действовало в
  -- минуту открытия сеанса: гость садится на известных ему условиях.
  "min_minutes"      SMALLINT NOT NULL DEFAULT 0,
  "rounding_minutes" SMALLINT NOT NULL DEFAULT 1,
  "is_active"        BOOLEAN NOT NULL DEFAULT true,
  "sort_order"       INTEGER NOT NULL DEFAULT 0,
  "created_by"       UUID,
  "updated_by"       UUID,
  "deleted_at"       TIMESTAMPTZ(6),
  "created_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "table_tariffs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "table_tariffs_named" CHECK (length(btrim("name")) > 0),
  CONSTRAINT "table_tariffs_scope_check" CHECK ("hall_id" IS NULL OR "table_id" IS NULL),
  CONSTRAINT "table_tariffs_days_check" CHECK ("days_mask" BETWEEN 1 AND 127),
  CONSTRAINT "table_tariffs_window_check"
    CHECK ("from_minute" BETWEEN 0 AND 1440 AND "to_minute" BETWEEN 0 AND 1440),
  CONSTRAINT "table_tariffs_price_check" CHECK ("price_per_hour" >= 0),
  CONSTRAINT "table_tariffs_min_check" CHECK ("min_minutes" BETWEEN 0 AND 1440),
  CONSTRAINT "table_tariffs_rounding_check" CHECK ("rounding_minutes" BETWEEN 1 AND 60)
);
ALTER TABLE "table_tariffs" DROP CONSTRAINT IF EXISTS "table_tariffs_branch_id_fkey";
ALTER TABLE "table_tariffs" ADD CONSTRAINT "table_tariffs_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "table_tariffs_branch_idx" ON "table_tariffs"("branch_id");
CREATE INDEX IF NOT EXISTS "table_tariffs_hall_idx" ON "table_tariffs"("hall_id");
CREATE INDEX IF NOT EXISTS "table_tariffs_table_idx" ON "table_tariffs"("table_id");
SELECT sync_attach('table_tariffs');

CREATE TABLE IF NOT EXISTS "table_sessions" (
  "id"                    UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"             UUID NOT NULL,
  "table_id"              UUID NOT NULL,
  -- Счёт стола. Сеанс открывается вместе со счётом: время и еда ложатся на
  -- один счёт, и стол его держит, пока не оплачен.
  "order_id"              UUID,
  "reservation_id"        UUID,
  -- Сеанс, с которого время перенесли сюда: сломался кий, погас свет —
  -- гость садится за соседний стол, а время не теряется.
  "moved_from_session_id" UUID,
  "status"                VARCHAR(8) NOT NULL DEFAULT 'RUNNING',
  "started_at"            TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "ended_at"              TIMESTAMPTZ(6),
  -- Пауза: сколько секунд сеанс стоял и когда встал. Право на паузу — своё,
  -- и каждая пауза попадает в журнал: иначе «поставь на паузу» станет
  -- способом играть бесплатно.
  "paused_seconds"        INTEGER NOT NULL DEFAULT 0,
  "paused_at"             TIMESTAMPTZ(6),
  -- С какой минуты идёт текущий отрезок: пауза дописывает отрезки до неё,
  -- возобновление ставит её заново. Отрезки — правда о времени, паузы —
  -- промежутки между ними, и ни одна минута не считается дважды.
  "resumed_at"            TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  -- Оплаченное вперёд: «дай час». Таймер знает предел, предупреждает за пять
  -- минут и по истечении не гасит свет сам — подсвечивает стол кассиру.
  "prepaid_minutes"       INTEGER,
  "guests_count"          INTEGER,
  -- Итог, посчитанный при закрытии: минуты к оплате (после минималки и
  -- округления) и сумма. До закрытия пусто — живой счётчик считает касса.
  "minutes_billed"        INTEGER,
  "amount"                DECIMAL(10,2) NOT NULL DEFAULT 0,
  "opened_by"             UUID,
  "closed_by"             UUID,
  "note"                  VARCHAR(250),
  "created_at"            TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"            TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "table_sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "table_sessions_status_check" CHECK ("status" IN ('RUNNING', 'PAUSED', 'CLOSED')),
  CONSTRAINT "table_sessions_paused_check" CHECK ("paused_seconds" >= 0),
  CONSTRAINT "table_sessions_prepaid_check" CHECK ("prepaid_minutes" IS NULL OR "prepaid_minutes" > 0),
  CONSTRAINT "table_sessions_closed_check"
    CHECK (("status" = 'CLOSED') = ("ended_at" IS NOT NULL)),
  CONSTRAINT "table_sessions_pause_check"
    CHECK (("status" = 'PAUSED') = ("paused_at" IS NOT NULL))
);
ALTER TABLE "table_sessions" DROP CONSTRAINT IF EXISTS "table_sessions_branch_id_fkey";
ALTER TABLE "table_sessions" ADD CONSTRAINT "table_sessions_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "table_sessions_branch_started_idx" ON "table_sessions"("branch_id", "started_at");
CREATE INDEX IF NOT EXISTS "table_sessions_table_idx" ON "table_sessions"("table_id");
CREATE INDEX IF NOT EXISTS "table_sessions_order_idx" ON "table_sessions"("order_id");
-- Один стол — один идущий сеанс. Второй «Старт» по тому же столу упадёт
-- здесь, а не создаст второй счётчик, который никто не заметит.
CREATE UNIQUE INDEX IF NOT EXISTS "table_sessions_one_open_key"
  ON "table_sessions"("table_id") WHERE "status" <> 'CLOSED';
SELECT sync_attach('table_sessions');

CREATE TABLE IF NOT EXISTS "table_session_spans" (
  "id"             UUID NOT NULL DEFAULT gen_random_uuid(),
  "session_id"     UUID NOT NULL,
  "tariff_id"      UUID,
  "started_at"     TIMESTAMPTZ(6) NOT NULL,
  "ended_at"       TIMESTAMPTZ(6) NOT NULL,
  "price_per_hour" DECIMAL(10,2) NOT NULL,
  "minutes"        INTEGER NOT NULL,
  "amount"         DECIMAL(10,2) NOT NULL,
  "name_snapshot"  VARCHAR(120) NOT NULL,
  "created_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "table_session_spans_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "table_session_spans_minutes_check" CHECK ("minutes" >= 0),
  CONSTRAINT "table_session_spans_order_check" CHECK ("ended_at" >= "started_at")
);
CREATE INDEX IF NOT EXISTS "table_session_spans_session_idx" ON "table_session_spans"("session_id");
SELECT sync_attach('table_session_spans');

-- Строка счёта за время: услуга без справочника (service_charge_id пуст),
-- названная тем, что гость понимает: «Бильярд · Стол 3 · 1 ч 40 мин».
ALTER TABLE "order_service_charges" ADD COLUMN IF NOT EXISTS "table_session_id" UUID;
CREATE INDEX IF NOT EXISTS "order_service_charges_session_idx"
  ON "order_service_charges"("table_session_id");

-- Ветка филиала для отрезков сеанса: у table_session_spans нет branch_id, и
-- без этой строки sync_row_branch вернула бы NULL, а строка поехала бы
-- веером во все филиалы — ровно та авария, ради которой функцию и завели.
-- Функция переписана целиком, потому что в SQL нельзя дописать ветку в CASE;
-- остальное в ней слово в слово как было в 20261201160000_order_service_charges.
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
    WHEN 'table_session_spans' THEN
      SELECT s.branch_id INTO v FROM table_sessions s WHERE s.id = (p_payload->>'session_id')::uuid;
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
