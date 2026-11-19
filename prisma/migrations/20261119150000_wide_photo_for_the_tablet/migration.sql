-- Второй кадр блюда — широкий, для планшета.
--
-- Гостевой сайт рисует блюдо в квадратной рамке, планшет — в той форме,
-- какой кафе сняло меню. Один снимок на оба места значит, что где-то он
-- обрежется: квадрат на планшете оставляет поля, широкий кадр на сайте
-- теряет бока. Поэтому кадра теперь два, и каждый показывается там, где
-- он свой.
--
-- Колонка пустая, и пока кафе не загрузило второй кадр, оба места берут
-- прежний: меню, снятое до этой миграции, выглядит ровно как выглядело.
--
-- Снимок лежит там же, где и первый, — в images, и связь та же самая:
-- картинку удалили, у блюда осталось null, а не ссылка в пустоту.
ALTER TABLE "dishes" ADD COLUMN IF NOT EXISTS "image_wide_id" uuid;
ALTER TABLE "combos" ADD COLUMN IF NOT EXISTS "image_wide_id" uuid;
ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "image_wide_id" uuid;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dishes_image_wide_id_fkey') THEN
    ALTER TABLE "dishes" ADD CONSTRAINT "dishes_image_wide_id_fkey"
      FOREIGN KEY ("image_wide_id") REFERENCES "images"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'combos_image_wide_id_fkey') THEN
    ALTER TABLE "combos" ADD CONSTRAINT "combos_image_wide_id_fkey"
      FOREIGN KEY ("image_wide_id") REFERENCES "images"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'categories_image_wide_id_fkey') THEN
    ALTER TABLE "categories" ADD CONSTRAINT "categories_image_wide_id_fkey"
      FOREIGN KEY ("image_wide_id") REFERENCES "images"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
