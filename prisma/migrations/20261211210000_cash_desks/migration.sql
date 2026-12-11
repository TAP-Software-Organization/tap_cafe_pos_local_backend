-- Несколько касс в филиале и передача денег между ними (Rasul, 11 Dec 2026:
-- «к каждой кассе привязать человека; перевод между кассами — один создаёт,
-- другой принимает; каждый расход выбирает, из какой кассы деньги»).
-- Парная миграция: то же имя и тот же текст в tap_cafe_pos_backend и
-- tap_cafe_pos_local_backend.
--
-- Как это устроено:
--   * Ящик смены — главная касса, как и была. Его считает закрытие смены
--     (открытие + оплаты − … ). Строк для него не заводим: «касса не
--     указана» (NULL) значит ящик смены, поэтому всё, что было до этой
--     миграции, осталось на своём месте.
--   * cash_desks — остальные кассы: сейф, касса управляющего, банк. У каждой
--     ответственный (holder_user_id) — он принимает переводы в неё.
--   * cash_movements.cash_desk_id — расход, аванс, внесение, изъятие не из
--     ящика, а из этой кассы. Такая строка не в смене (shift_id NULL) и
--     ожидаемые наличные смены не трогает.
--   * cash_transfers — перевод: из ящика смены или кассы в кассу или ящик.
--     Создатель отдаёт деньги — из источника они уходят сразу (PENDING); в
--     получатель приходят, когда ответственный принял (ACCEPTED). Отказ или
--     отмена (REJECTED / CANCELLED) — деньги остались, где были.
--   * expenses.cash_desk_id — расход бухгалтерии оплачен из этой кассы.
--
-- Кто пишет (docs/SYNC-CONTRACT.md, R11):
--   cash_desks      — только облако (кассы заводит владелец в кабинете).
--   cash_transfers  — только бокс (деньги пишутся там, где касса, R9);
--                     кабинет — командой бокса. Строка меняется только
--                     статусом, один раз: из PENDING в итог.
--   cash_movements  — как и было, только бокс.
--   expenses        — как и было, обе стороны.
--
-- Ни одного FK между синкаемыми таблицами (R2/R4): все ссылки — простые uuid.
-- Виды — varchar с CHECK, не enum.

CREATE TABLE IF NOT EXISTS "cash_desks" (
  "id"             UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"      UUID NOT NULL,
  "name"           VARCHAR(80) NOT NULL,
  "kind"           VARCHAR(8) NOT NULL DEFAULT 'CASH',
  "holder_user_id" UUID,
  "sort_order"     INTEGER NOT NULL DEFAULT 0,
  "archived_at"    TIMESTAMPTZ(6),
  "created_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "cash_desks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "cash_desks_named" CHECK (length(btrim("name")) > 0),
  CONSTRAINT "cash_desks_kind_check" CHECK ("kind" IN ('CASH', 'BANK'))
);
ALTER TABLE "cash_desks" DROP CONSTRAINT IF EXISTS "cash_desks_branch_id_fkey";
ALTER TABLE "cash_desks" ADD CONSTRAINT "cash_desks_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "cash_desks_branch_idx" ON "cash_desks"("branch_id");
SELECT sync_attach('cash_desks');

ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "cash_desk_id" UUID;
CREATE INDEX IF NOT EXISTS "cash_movements_desk_idx" ON "cash_movements"("cash_desk_id");

CREATE TABLE IF NOT EXISTS "cash_transfers" (
  "id"            UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"     UUID NOT NULL,
  "from_desk_id"  UUID,
  "from_shift_id" UUID,
  "to_desk_id"    UUID,
  "to_shift_id"   UUID,
  "amount"        DECIMAL(10,2) NOT NULL,
  "comment"       VARCHAR(500),
  "status"        VARCHAR(12) NOT NULL DEFAULT 'PENDING',
  "created_by"    UUID,
  "decided_by"    UUID,
  "decided_at"    TIMESTAMPTZ(6),
  "created_at"    TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"    TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "cash_transfers_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "cash_transfers_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "cash_transfers_status_check"
    CHECK ("status" IN ('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED')),
  -- Из ящика в ящик — не перевод; из кассы в неё же — тоже.
  CONSTRAINT "cash_transfers_two_ends"
    CHECK (("from_desk_id" IS NOT NULL OR "to_desk_id" IS NOT NULL)
       AND "from_desk_id" IS DISTINCT FROM "to_desk_id")
);
ALTER TABLE "cash_transfers" DROP CONSTRAINT IF EXISTS "cash_transfers_branch_id_fkey";
ALTER TABLE "cash_transfers" ADD CONSTRAINT "cash_transfers_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "cash_transfers_branch_created_idx" ON "cash_transfers"("branch_id", "created_at");
CREATE INDEX IF NOT EXISTS "cash_transfers_from_shift_idx" ON "cash_transfers"("from_shift_id");
CREATE INDEX IF NOT EXISTS "cash_transfers_to_shift_idx" ON "cash_transfers"("to_shift_id");
SELECT sync_attach('cash_transfers');

ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "cash_desk_id" UUID;
