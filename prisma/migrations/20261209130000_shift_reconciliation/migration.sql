-- Сверка реальных денег с системными, по сменам (Rasul, 8 Dec 2026: «если
-- плюсы и минусы не нашлись, фиксируем прибыль как на кассе, то есть реальные
-- деньги»; «показать заказы не только по дням, а по сменам»).
--
-- 1. Смена хранит, что насчитала касса при закрытии и что пересчитал кассир:
--    expected_cash / expected_card — сколько должно быть по системе (наличные
--    в ящике; карта — по терминалу), counted_card — итог терминала, который
--    ввёл кассир (наличные он и раньше вводил в closing_cash), и разница по
--    каждому способу: cash_difference = closing_cash − expected_cash,
--    card_difference = counted_card − expected_card. Минус — недостача, плюс —
--    излишек. Пишет только бокс, при закрытии смены (R9: деньги — там, где
--    касса). Всё nullable: старый бокс закрывает смену без них, и отчёт
--    досчитывает ожидаемое сам.
--
-- 2. shift_reconciliations — объяснения разницы, которые админ нашёл потом:
--    забытая оплата, не тот способ оплаты, не записанный расход. Каждое — со
--    своей суммой (той же знаковой, что и разница: недостачу −50 объясняет
--    строка −50) и комментарием. Правило: что не объяснено, то фиксируется как
--    реальные деньги — строкой «Недостача / излишек по кассе» в прибыли и в
--    отчёте «Касса за день / смену» сразу при закрытии; объяснение потом
--    переносит часть из «необъяснённой» в «объяснённую».
--    Пишет только облако (кабинет, accounting.manage); бокс получает строки
--    синком и только читает. Строка пишется один раз (R10): поправка — сторно
--    (reversal_of, та же сумма с обратным знаком, одно на строку). Без FK к
--    сменам (R2: строка может прийти раньше смены).
--
-- 3. branches.day_start_minutes — во сколько у филиала кончается рабочий день
--    (минуты после полуночи, 0–720). Пусто или 0 — в полночь, как было; 300 —
--    в 05:00, и заказ, закрытый в 00:30, остаётся во вчерашнем дне отчётов.
--    Пишет кабинет, читают облако и бокс.
--
-- 4. Индексы под выборки по смене: оплаты по смене, смены филиала по времени.
--
-- Парная миграция: то же имя и тот же текст в tap_cafe_pos_backend.
-- Новые колонки — в HELD_COLUMNS, новая таблица — в HELD_TABLES.

ALTER TABLE "shifts" ADD COLUMN IF NOT EXISTS "expected_cash" DECIMAL(10,2);
ALTER TABLE "shifts" ADD COLUMN IF NOT EXISTS "expected_card" DECIMAL(10,2);
ALTER TABLE "shifts" ADD COLUMN IF NOT EXISTS "counted_card" DECIMAL(10,2);
ALTER TABLE "shifts" ADD COLUMN IF NOT EXISTS "cash_difference" DECIMAL(10,2);
ALTER TABLE "shifts" ADD COLUMN IF NOT EXISTS "card_difference" DECIMAL(10,2);

ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "day_start_minutes" SMALLINT;
ALTER TABLE "branches" DROP CONSTRAINT IF EXISTS "branches_day_start_minutes_check";
ALTER TABLE "branches" ADD CONSTRAINT "branches_day_start_minutes_check"
  CHECK ("day_start_minutes" IS NULL OR ("day_start_minutes" >= 0 AND "day_start_minutes" <= 720));

CREATE TABLE IF NOT EXISTS "shift_reconciliations" (
  "id"          UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"   UUID NOT NULL,
  "shift_id"    UUID NOT NULL,
  "method"      VARCHAR(8) NOT NULL,
  "kind"        VARCHAR(24) NOT NULL,
  "amount"      DECIMAL(10,2) NOT NULL,
  "comment"     VARCHAR(500) NOT NULL,
  "link_id"     UUID,
  "reversal_of" UUID,
  "created_by"  UUID,
  "created_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "shift_reconciliations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "shift_reconciliations_method_check" CHECK ("method" IN ('CASH', 'CARD')),
  CONSTRAINT "shift_reconciliations_kind_check"
    CHECK ("kind" IN ('LATE_PAYMENT', 'WRONG_METHOD', 'UNRECORDED_EXPENSE', 'COUNT_ERROR', 'OTHER')),
  CONSTRAINT "shift_reconciliations_amount_check" CHECK ("amount" <> 0),
  CONSTRAINT "shift_reconciliations_comment_check" CHECK (length(btrim("comment")) > 0)
);

ALTER TABLE "shift_reconciliations" DROP CONSTRAINT IF EXISTS "shift_reconciliations_branch_id_fkey";
ALTER TABLE "shift_reconciliations" ADD CONSTRAINT "shift_reconciliations_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX IF NOT EXISTS "shift_reconciliations_reversal_of_key" ON "shift_reconciliations"("reversal_of");
CREATE INDEX IF NOT EXISTS "shift_reconciliations_shift_idx" ON "shift_reconciliations"("shift_id");

CREATE INDEX IF NOT EXISTS "shifts_branch_opened_idx" ON "shifts"("branch_id", "opened_at");
CREATE INDEX IF NOT EXISTS "order_payments_shift_idx" ON "order_payments"("shift_id");
CREATE INDEX IF NOT EXISTS "order_payments_branch_created_idx" ON "order_payments"("branch_id", "created_at");

SELECT sync_attach('shift_reconciliations');
