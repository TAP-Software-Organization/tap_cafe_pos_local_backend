-- Четвёртый язык меню — турецкий.
--
-- Кафе в Ашхабаде кормят турецких гостей и сами держат турецкую кухню:
-- «Дурумлер», «Искендер», «Менемен» — это уже турецкие названия, набранные
-- по-русски. Меню на их родном языке — не вежливость, а то же самое, чем
-- для местного гостя является туркменский.
--
-- Добавляется ровно то, что читает гость. Складские, служебные и
-- внутренние названия — продукты, склады, места хранения, услуги — гостю
-- не показываются, и четвёртого языка им не нужно: его пришлось бы
-- заполнять руками без единого читателя.
--
-- Колонки необязательные. Кафе, которое по-турецки не говорит, не обязано
-- ничего заполнять, а приложение, не нашедшее перевода, показывает
-- название на языке, который есть, — как это уже устроено для туркменского.
ALTER TABLE categories      ADD COLUMN IF NOT EXISTS name_tr varchar(50);
ALTER TABLE dishes          ADD COLUMN IF NOT EXISTS name_tr varchar(250);
ALTER TABLE dishes          ADD COLUMN IF NOT EXISTS description_tr varchar(250);
ALTER TABLE dishes          ADD COLUMN IF NOT EXISTS ingredients_tr varchar(500);
ALTER TABLE dish_variants   ADD COLUMN IF NOT EXISTS name_tr varchar(120);
ALTER TABLE dish_sizes      ADD COLUMN IF NOT EXISTS name_tr varchar(50);
ALTER TABLE dish_ingredients ADD COLUMN IF NOT EXISTS name_tr varchar(50);
ALTER TABLE extras          ADD COLUMN IF NOT EXISTS name_tr varchar(50);
ALTER TABLE combos          ADD COLUMN IF NOT EXISTS name_tr varchar(50);
ALTER TABLE combos          ADD COLUMN IF NOT EXISTS description_tr varchar(250);
ALTER TABLE combo_slots     ADD COLUMN IF NOT EXISTS name_tr varchar(50);
ALTER TABLE promotions      ADD COLUMN IF NOT EXISTS name_tr varchar(50);
ALTER TABLE promotions      ADD COLUMN IF NOT EXISTS badge_tr varchar(30);

-- Название варианта запоминается в строке заказа на момент продажи: чек
-- печатается тем, что было продано, а не тем, что в меню называется сейчас.
ALTER TABLE order_items     ADD COLUMN IF NOT EXISTS variant_name_tr varchar(120);
