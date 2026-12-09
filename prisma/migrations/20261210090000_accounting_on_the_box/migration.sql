-- «Бухгалтерия» на боксе (Rasul, 9 Dec 2026: «нужно добавить бухгалтерию тоже
-- в локальный бокс»). Парная миграция: то же имя и тот же текст в
-- tap_cafe_pos_backend и tap_cafe_pos_local_backend.
--
-- В облаке эти таблицы уже есть (20261208200000_accounting,
-- 20261209100000_accounting_salaries) — там каждая команда ниже ничего не
-- меняет: CREATE … IF NOT EXISTS, ключи снимаются и ставятся заново теми же.
-- На боксе они появляются впервые, слово в слово как в облаке.
--
-- Кто пишет (docs/SYNC-CONTRACT.md, R11):
--   expense_categories — только облако (владелец в кабинете). Бокс читает.
--                        Строки без филиала: уходят только боксам своей
--                        компании (TENANT_TABLES в sync-engine).
--   salary_rates       — только облако (ставки ведут в кабинете). Бокс читает
--                        и считает по ним начисления.
--   expenses, expense_templates, salary_entries — оба: кабинет и касса своего
--                        филиала; последняя запись выигрывает, как у меню.
--                        Расход «на всю компанию» (branch_id NULL) бокс не
--                        пишет: push-scope отказывает строке без филиала.
--   accounting_events  — журнал каждой стороны, не синхронизируется.
--
-- Повторяющиеся расходы рождаются на обеих сторонах, без дублей: id месяца
-- выводится из (template_id, period_month) — uuid v3 (recurring.ts,
-- generatedExpenseId), так что облако и бокс делают одну и ту же строку. Не
-- тронутая руками строка месяца (updated_by и deleted_at пусты) никогда не
-- затирает уже существующую — ни правку, ни удаление (guard «generated
-- month» в обоих движках синка).
--
-- Внешние ключи — те же, что в облаке: родитель всегда записан раньше
-- ребёнка (статья раньше расхода, расход раньше выплаты в одной
-- транзакции), снимок идёт в порядке ключей, а промах ключа (23503) бокс
-- закрывает запросом родителя (R4).

CREATE TABLE IF NOT EXISTS "expense_categories" (
  "id"          UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"   UUID NOT NULL,
  "code"        VARCHAR(32),
  "name"        VARCHAR(80) NOT NULL,
  "name_ru"     VARCHAR(80),
  "name_tk"     VARCHAR(80),
  "name_en"     VARCHAR(80),
  "accrual"     BOOLEAN NOT NULL DEFAULT false,
  "sort_order"  INTEGER NOT NULL DEFAULT 0,
  "archived_at" TIMESTAMPTZ(6),
  "created_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "expense_categories_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expense_categories_named" CHECK (length(btrim("name")) > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS "expense_categories_tenant_code_key" ON "expense_categories"("tenant_id", "code");
ALTER TABLE "expense_categories" DROP CONSTRAINT IF EXISTS "expense_categories_tenant_id_fkey";
ALTER TABLE "expense_categories" ADD CONSTRAINT "expense_categories_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "expense_templates" (
  "id"                UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"         UUID NOT NULL,
  "branch_id"         UUID,
  "category_id"       UUID NOT NULL,
  "amount"            DECIMAL(14,2) NOT NULL,
  "day_of_month"      INTEGER NOT NULL DEFAULT 1,
  "comment"           VARCHAR(500),
  "start_month"       DATE NOT NULL,
  "end_month"         DATE,
  "generated_through" DATE,
  "created_by"        UUID,
  "updated_by"        UUID,
  "archived_at"       TIMESTAMPTZ(6),
  "created_at"        TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"        TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "expense_templates_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expense_templates_amount_positive" CHECK ("amount" > 0),
  CONSTRAINT "expense_templates_day" CHECK ("day_of_month" BETWEEN 1 AND 31),
  CONSTRAINT "expense_templates_months" CHECK (
    EXTRACT(DAY FROM "start_month") = 1
    AND ("end_month" IS NULL OR (EXTRACT(DAY FROM "end_month") = 1 AND "end_month" >= "start_month"))
  )
);
CREATE INDEX IF NOT EXISTS "expense_templates_tenant_branch_idx" ON "expense_templates"("tenant_id", "branch_id");
ALTER TABLE "expense_templates" DROP CONSTRAINT IF EXISTS "expense_templates_tenant_id_fkey";
ALTER TABLE "expense_templates" ADD CONSTRAINT "expense_templates_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "expense_templates" DROP CONSTRAINT IF EXISTS "expense_templates_branch_id_fkey";
ALTER TABLE "expense_templates" ADD CONSTRAINT "expense_templates_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "expense_templates" DROP CONSTRAINT IF EXISTS "expense_templates_category_id_fkey";
ALTER TABLE "expense_templates" ADD CONSTRAINT "expense_templates_category_id_fkey"
  FOREIGN KEY ("category_id") REFERENCES "expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "expenses" (
  "id"           UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"    UUID NOT NULL,
  "branch_id"    UUID,
  "category_id"  UUID NOT NULL,
  "amount"       DECIMAL(14,2) NOT NULL,
  "paid_on"      DATE NOT NULL,
  "period_month" DATE NOT NULL,
  "comment"      VARCHAR(500),
  "template_id"  UUID,
  "created_by"   UUID,
  "updated_by"   UUID,
  "deleted_by"   UUID,
  "deleted_at"   TIMESTAMPTZ(6),
  "created_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "expenses_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expenses_amount_positive" CHECK ("amount" > 0),
  CONSTRAINT "expenses_period_month_first" CHECK (EXTRACT(DAY FROM "period_month") = 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS "expenses_template_period_key" ON "expenses"("template_id", "period_month");
CREATE INDEX IF NOT EXISTS "expenses_tenant_branch_period_idx" ON "expenses"("tenant_id", "branch_id", "period_month");
CREATE INDEX IF NOT EXISTS "expenses_tenant_period_idx" ON "expenses"("tenant_id", "period_month");
ALTER TABLE "expenses" DROP CONSTRAINT IF EXISTS "expenses_tenant_id_fkey";
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "expenses" DROP CONSTRAINT IF EXISTS "expenses_branch_id_fkey";
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "expenses" DROP CONSTRAINT IF EXISTS "expenses_category_id_fkey";
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_category_id_fkey"
  FOREIGN KEY ("category_id") REFERENCES "expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "expenses" DROP CONSTRAINT IF EXISTS "expenses_template_id_fkey";
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_template_id_fkey"
  FOREIGN KEY ("template_id") REFERENCES "expense_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "accounting_events" (
  "id"          UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"   UUID NOT NULL,
  "entity_type" VARCHAR(32) NOT NULL,
  "entity_id"   UUID NOT NULL,
  "action"      VARCHAR(32) NOT NULL,
  "actor_id"    UUID,
  "before"      JSONB,
  "after"       JSONB,
  "at"          TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "accounting_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "accounting_events_entity_idx" ON "accounting_events"("tenant_id", "entity_id", "at");
ALTER TABLE "accounting_events" DROP CONSTRAINT IF EXISTS "accounting_events_tenant_id_fkey";
ALTER TABLE "accounting_events" ADD CONSTRAINT "accounting_events_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "salary_rates" (
  "id"             UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"      UUID NOT NULL,
  "branch_id"      UUID NOT NULL,
  "user_id"        UUID NOT NULL,
  "kind"           VARCHAR(16) NOT NULL,
  "amount"         DECIMAL(14,2) NOT NULL,
  "effective_from" DATE NOT NULL,
  "comment"        VARCHAR(500),
  "created_by"     UUID,
  "deleted_by"     UUID,
  "deleted_at"     TIMESTAMPTZ(6),
  "created_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "salary_rates_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "salary_rates_kind_check" CHECK ("kind" IN ('MONTHLY', 'HOURLY', 'NONE')),
  CONSTRAINT "salary_rates_amount_check" CHECK (
    ("kind" = 'NONE' AND "amount" = 0) OR ("kind" <> 'NONE' AND "amount" > 0)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS "salary_rates_live_key" ON "salary_rates"("branch_id", "user_id", "effective_from")
  WHERE "deleted_at" IS NULL;
CREATE INDEX IF NOT EXISTS "salary_rates_tenant_branch_idx" ON "salary_rates"("tenant_id", "branch_id", "effective_from");
ALTER TABLE "salary_rates" DROP CONSTRAINT IF EXISTS "salary_rates_tenant_id_fkey";
ALTER TABLE "salary_rates" ADD CONSTRAINT "salary_rates_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "salary_rates" DROP CONSTRAINT IF EXISTS "salary_rates_branch_id_fkey";
ALTER TABLE "salary_rates" ADD CONSTRAINT "salary_rates_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "salary_entries" (
  "id"           UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"    UUID NOT NULL,
  "branch_id"    UUID NOT NULL,
  "user_id"      UUID NOT NULL,
  "period_month" DATE NOT NULL,
  "kind"         VARCHAR(16) NOT NULL,
  "amount"       DECIMAL(14,2) NOT NULL,
  "on_date"      DATE NOT NULL,
  "comment"      VARCHAR(500),
  "expense_id"   UUID,
  "created_by"   UUID,
  "deleted_by"   UUID,
  "deleted_at"   TIMESTAMPTZ(6),
  "created_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "salary_entries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "salary_entries_kind_check" CHECK ("kind" IN ('PAYOUT', 'BONUS', 'DEDUCTION')),
  CONSTRAINT "salary_entries_amount_positive" CHECK ("amount" > 0),
  CONSTRAINT "salary_entries_period_month_first" CHECK (EXTRACT(DAY FROM "period_month") = 1),
  CONSTRAINT "salary_entries_comment_check" CHECK (
    "kind" = 'PAYOUT' OR length(btrim(COALESCE("comment", ''))) > 0
  ),
  CONSTRAINT "salary_entries_expense_check" CHECK (("kind" = 'PAYOUT') = ("expense_id" IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS "salary_entries_expense_id_key" ON "salary_entries"("expense_id");
CREATE INDEX IF NOT EXISTS "salary_entries_tenant_branch_period_idx" ON "salary_entries"("tenant_id", "branch_id", "period_month");
ALTER TABLE "salary_entries" DROP CONSTRAINT IF EXISTS "salary_entries_tenant_id_fkey";
ALTER TABLE "salary_entries" ADD CONSTRAINT "salary_entries_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "salary_entries" DROP CONSTRAINT IF EXISTS "salary_entries_branch_id_fkey";
ALTER TABLE "salary_entries" ADD CONSTRAINT "salary_entries_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "salary_entries" DROP CONSTRAINT IF EXISTS "salary_entries_expense_id_fkey";
ALTER TABLE "salary_entries" ADD CONSTRAINT "salary_entries_expense_id_fkey"
  FOREIGN KEY ("expense_id") REFERENCES "expenses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Захват: строки, которые есть в облаке до этой миграции, в outbox не
-- попадают — бокс получает их снимком или доотдачей (held-catchup.ts), когда
-- доложит эту миграцию. accounting_events не захватывается.
SELECT sync_attach('expense_categories');
SELECT sync_attach('expense_templates');
SELECT sync_attach('expenses');
SELECT sync_attach('salary_rates');
SELECT sync_attach('salary_entries');
