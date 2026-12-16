-- Доля персонала в услуге и плата за бронь как услуга (17 дек 2026).
--
-- Расул, 17 дек 2026: «мне особенно интересно деньги за сервис, чтобы считать
-- сколько давать официантам» и «плату за бронь тоже переведем в услуги».
--
-- До сих пор система не знала, какая услуга — деньги официанта. Заработок в
-- приложении официанта складывался из всех наценок подряд, а в бильярдной это
-- значит, что в него попадала вся стоимость партий: время стола — тоже
-- услуга. Платить по такой цифре нельзя.
--
--   staff_share_percent — сколько процентов услуги идёт персоналу. Ноль у
--     всего, что заведено раньше: время столов и VIP-кабинка долю персонала
--     не получают, пока её не поставят руками. Процентом, а не галочкой: из
--     пятнадцати процентов за обслуживание официантам отдают, например,
--     половину, и считать эту половину в уме каждый месяц — лишняя работа.
--
--   on_booking — услуга встаёт на заказ, пришедший из брони. Это то самое
--     «сколько стоит придержать стол», которое с 7 октября живёт отдельным
--     числом на филиале (branches.booking_fee). Колонку филиала эта миграция
--     не трогает: пока боксы не обновятся, плату берёт она. Переносят деньги
--     отдельным скриптом, и до переноса бокс берёт либо услугу, либо старую
--     колонку, но никогда обе.
--
-- Снимок доли ложится и в строку заказа: услуга, у которой завтра поменяют
-- долю, не должна переписывать вчерашние выплаты — ровно по той же причине,
-- по которой строка хранит снимок названия и ставки.
--
-- Обе таблицы синкуются в обе стороны, поэтому у сервера (tap_backend_main)
-- миграция с ТЕМ ЖЕ именем и тем же SQL, выкатывается вместе с этой, а новые
-- колонки до обновления боксов стоят в HELD_COLUMNS. Иначе первая же строка с
-- ними заклинит применение синка с 42703.
--
-- Добавляющая и с умолчаниями: бокс, который её ещё не прогнал, работает
-- по-прежнему, а строка без этих колонок читается как «доли нет, за бронь не
-- берётся».
ALTER TABLE "service_charges"
  ADD COLUMN IF NOT EXISTS "staff_share_percent" NUMERIC(5,2) NOT NULL DEFAULT 0;

ALTER TABLE "service_charges"
  ADD COLUMN IF NOT EXISTS "on_booking" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "service_charges" DROP CONSTRAINT IF EXISTS "service_charges_staff_share_check";
ALTER TABLE "service_charges" ADD CONSTRAINT "service_charges_staff_share_check"
  CHECK ("staff_share_percent" >= 0 AND "staff_share_percent" <= 100);

ALTER TABLE "order_service_charges"
  ADD COLUMN IF NOT EXISTS "staff_share_percent" NUMERIC(5,2) NOT NULL DEFAULT 0;

ALTER TABLE "order_service_charges" DROP CONSTRAINT IF EXISTS "order_service_charges_staff_share_check";
ALTER TABLE "order_service_charges" ADD CONSTRAINT "order_service_charges_staff_share_check"
  CHECK ("staff_share_percent" >= 0 AND "staff_share_percent" <= 100);
