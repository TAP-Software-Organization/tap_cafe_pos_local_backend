-- Принтеры чеков филиала (5 Dec 2026).
--
-- До этой миграции у филиала был один принтер чеков — колонки receipt_* на
-- branches. В кафе три кассы, и у каждой свой принтер рядом: счёт должен
-- выходить у той кассы, которая его попросила, а не у соседней. Здесь список
-- принтеров филиала; какая касса печатает на каком — выбор самой кассы
-- (хранится на устройстве), она называет принтер в запросе счёта.
--
-- Принтер филиала на branches остаётся принтером по умолчанию: старая касса
-- никакого принтера не называет и печатает на нём, как печатала. Оформление
-- чека (логотип, слоган, стили) — тоже по-прежнему у филиала.
--
-- is_courier — принтер, на котором выходит чек курьеру при принятии заказа
-- доставки. Без отмеченного — принтер филиала по умолчанию.
--
-- Удаление мягкое (deleted_at), как у справочника услуг: синхронизация несёт
-- его как обычное обновление строки.
CREATE TABLE IF NOT EXISTS "receipt_printers" (
  "id"           UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"    UUID NOT NULL,
  "name"         VARCHAR(50) NOT NULL,
  "printer_ip"   VARCHAR(45),
  "printer_port" INTEGER NOT NULL DEFAULT 9100,
  "printer_model" VARCHAR(16) NOT NULL DEFAULT 'xprinter',
  "paper_width"  SMALLINT NOT NULL DEFAULT 80,
  "language"     VARCHAR(2) NOT NULL DEFAULT 'ru',
  "is_courier"   BOOLEAN NOT NULL DEFAULT false,
  "is_active"    BOOLEAN NOT NULL DEFAULT true,
  "deleted_at"   TIMESTAMPTZ(6),
  "created_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "receipt_printers_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "receipt_printers" DROP CONSTRAINT IF EXISTS "receipt_printers_branch_id_fkey";
ALTER TABLE "receipt_printers" ADD CONSTRAINT "receipt_printers_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX IF NOT EXISTS "receipt_printers_branch_idx"
  ON "receipt_printers"("branch_id");

-- Capture. The table carries branch_id, so sync_row_branch resolves it by its
-- first rule, and push-scope needs no rule of its own.
SELECT sync_attach('receipt_printers');
