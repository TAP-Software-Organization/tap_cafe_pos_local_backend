-- «Бухгалтерия», фаза 2: деньги, которые взяли из кассы или положили в неё
-- не за заказ (Rasul, 8 Dec 2026). Расход из кассы, аванс сотруднику,
-- внесение и изъятие наличных.
--
-- Пишет только бокс (R9: деньги записываются там, где касса), в открытую
-- смену; облако только читает. Строка пишется один раз и не меняется (R10):
-- ошибка исправляется сторнирующей строкой — тот же type, сумма с обратным
-- знаком, reversal_of указывает на исправляемую. У каждой строки не больше
-- одного сторно. Поэтому сумма amount по type — всегда верная цифра, в каком
-- порядке строки ни пришли бы.
--
-- Ожидаемые наличные в ящике при закрытии смены:
--   открытие + оплаты наличными − возвраты наличными + погашения долгов
--   наличными + CASH_IN − EXPENSE − SALARY_ADVANCE − CASH_OUT.
--
-- Ни одного FK между синкаемыми таблицами (R2/R4): shift_id, category_id
-- (статья расхода из облачной бухгалтерии), staff_id, reversal_of и
-- created_by — простые uuid. Вид — varchar с CHECK, не enum: новый вид —
-- это правка CHECK, а не значение enum, на котором старый бокс упадёт.
-- Колонки deleted_at нет намеренно: удалённая строка в журнале денег —
-- это переписанное прошлое.

CREATE TABLE IF NOT EXISTS "cash_movements" (
  "id"          UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"   UUID NOT NULL,
  "shift_id"    UUID,
  "type"        VARCHAR(16) NOT NULL,
  "amount"      DECIMAL(10,2) NOT NULL,
  "comment"     VARCHAR(500) NOT NULL,
  "category_id" UUID,
  "staff_id"    UUID,
  "reversal_of" UUID,
  "created_by"  UUID,
  "created_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "cash_movements_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "cash_movements_type_check"
    CHECK ("type" IN ('EXPENSE', 'SALARY_ADVANCE', 'CASH_IN', 'CASH_OUT')),
  CONSTRAINT "cash_movements_amount_check"
    CHECK (("reversal_of" IS NULL AND "amount" > 0) OR ("reversal_of" IS NOT NULL AND "amount" < 0)),
  CONSTRAINT "cash_movements_comment_check" CHECK (length(btrim("comment")) > 0)
);

ALTER TABLE "cash_movements" DROP CONSTRAINT IF EXISTS "cash_movements_branch_id_fkey";
ALTER TABLE "cash_movements" ADD CONSTRAINT "cash_movements_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Одно сторно на строку.
CREATE UNIQUE INDEX IF NOT EXISTS "cash_movements_reversal_of_key" ON "cash_movements"("reversal_of");
CREATE INDEX IF NOT EXISTS "cash_movements_branch_created_idx" ON "cash_movements"("branch_id", "created_at");
CREATE INDEX IF NOT EXISTS "cash_movements_shift_idx" ON "cash_movements"("shift_id");

SELECT sync_attach('cash_movements');
