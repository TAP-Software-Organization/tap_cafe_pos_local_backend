-- Категории складских позиций (Байхан, 7 дек 2026).
--
-- Номенклатура приходит к нам деревом: «Бар / Алкоголь / Виски», «Кухня /
-- Молочные изделия». Справочник же был плоским списком — на семистах позициях
-- одного кафе это список, по которому нельзя работать: ни собрать, ни
-- пересчитать, ни найти глазами.
--
-- Категория — такая же вещь филиала, как и сама позиция: боксу отдаются только
-- строки его филиала, поэтому сетевой категории он бы никогда не увидел. У
-- двух филиалов одной сети категории свои, а связывает их tenant_id — по нему
-- и считаются отчёты по сети.
--
-- Позиция без категории — не ошибка и не брак данных: category_id пусто, и
-- списки показывают такие позиции под именем «Остальные». Отдельной строкой
-- эти «Остальные» не заводим. Такая строка была бы у каждого филиала своя, её
-- можно было бы переименовать, выключить или удалить — и «остальные»
-- перестали бы быть остальными ровно в тот день, когда кто-то это сделал.
--
-- Внешнего ключа с stock_products на категорию нет намеренно. Позиция и её
-- категория едут на бокс порознь, и позиция может приехать первой — ключ
-- отправил бы её в парковку (R3). По той же причине ссылка на исчезнувшую
-- категорию не ломает позицию: читающий код считает её «Остальными», ровно
-- как и пустоту.
CREATE TABLE IF NOT EXISTS "stock_categories" (
  "id"         UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"  UUID NOT NULL,
  "branch_id"  UUID NOT NULL,
  "name_en"    VARCHAR(120) NOT NULL,
  "name_ru"    VARCHAR(120),
  "name_tm"    VARCHAR(120),
  -- Порядок в списке: кафе ставит свои группы так, как привыкло их читать,
  -- а не так, как они легли по алфавиту.
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "is_active"  BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "stock_categories_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "stock_categories_branch_id_fkey" FOREIGN KEY ("branch_id")
    REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "stock_categories_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "stock_categories_branch_idx" ON "stock_categories" ("branch_id");
CREATE INDEX IF NOT EXISTS "stock_categories_tenant_idx" ON "stock_categories" ("tenant_id");

ALTER TABLE "stock_products" ADD COLUMN IF NOT EXISTS "category_id" UUID;

-- «Покажи всё из этой категории» — запрос каждого экрана склада.
CREATE INDEX IF NOT EXISTS "stock_products_category_idx" ON "stock_products" ("category_id");

SELECT sync_attach('stock_categories');
