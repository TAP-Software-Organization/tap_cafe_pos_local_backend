-- Журнал действий по заказам и деньгам (6 Dec 2026).
--
-- «Кто принял оплату, кто закрыл, кто отменил» — одна строка на одно
-- действие человека: создан заказ, дозаказ, счёт напечатан, оплата принята,
-- оплата отменена, заказ закрыт, отменён, блюдо отменено, пересадка, выдача,
-- курьер, смена. Пишет тот, кто сделал действие (бокс или облако), в той же
-- транзакции, что и само действие; синком строка уезжает на другую сторону.
--
-- Строка пишется один раз и больше не меняется (как stock_movements, R10):
-- журнал, который можно править, ничего не доказывает. Сервер отбрасывает
-- UPDATE и DELETE этой таблицы от бокса (APPEND_ONLY).
--
-- `action` — строка, а не enum: новое действие добавляется кодом, без
-- миграции, и старая сторона примет его как есть (R2: enum значения
-- add-only и ждут все боксы; здесь ждать нечего).
--
-- `order_id` — простая колонка без внешнего ключа: событие может приехать
-- раньше заказа (R3), а у событий смены заказа нет вовсе. Имя и роль
-- сотрудника — снимок на момент действия: уволенный или переименованный
-- сотрудник не должен переписывать вчерашний журнал.
CREATE TABLE IF NOT EXISTS "order_events" (
  "id"            UUID NOT NULL,
  "branch_id"     UUID NOT NULL,
  "order_id"      UUID,
  "order_number"  INTEGER,
  "action"        VARCHAR(64) NOT NULL,
  "actor_user_id" UUID,
  "actor_name"    VARCHAR(120),
  "actor_role"    VARCHAR(120),
  "device"        VARCHAR(120),
  "amount"        DECIMAL(12, 2),
  "details"       JSONB NOT NULL DEFAULT '{}'::jsonb,
  "occurred_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "order_events_pkey" PRIMARY KEY ("id")
);

-- Журнал читают по филиалу за период и по одному заказу.
CREATE INDEX IF NOT EXISTS "order_events_branch_time_idx"
  ON "order_events"("branch_id", "occurred_at");
CREATE INDEX IF NOT EXISTS "order_events_order_idx"
  ON "order_events"("order_id");

-- Capture. Филиал строка называет сама (branch_id), sync_row_branch его видит.
SELECT sync_attach('order_events');
